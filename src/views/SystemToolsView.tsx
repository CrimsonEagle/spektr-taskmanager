import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  ArrowClockwise as RotateCw,
  ArrowDown,
  ArrowsClockwise as RefreshCw,
  ArrowUp,
  CheckCircle as CheckCircle2,
  ClipboardText,
  Eye,
  EyeSlash,
  FileLock as FileLock2,
  FolderLock as FolderSearch,
  FolderOpen,
  GearSix as Cog,
  Lock,
  MagnifyingGlass as Search,
  Play,
  Plus,
  RocketLaunch as Rocket,
  Shield,
  SlidersHorizontal,
  Stop as Square,
  Trash as Trash2,
  UploadSimple as Upload,
  X,
} from "@phosphor-icons/react";
import {
  localizeFileLockAppType,
  localizeServiceStatus,
  localizeStartupScope,
  useI18n,
} from "../i18n";
import { api } from "../lib/tauri";
import {
  ActionResult,
  FileLockEntry,
  ProcessRule,
  ServiceEntry,
  StartupEntry,
  ToolSubTab,
} from "../types/telemetry";

interface SystemToolsViewProps {
  activeSubTab: ToolSubTab;
  onSubTabChange: (tab: ToolSubTab) => void;
  isElevated?: boolean | null;
  onInspectPid: (pid: number) => void;
  onActionFeedback: (res: ActionResult) => void;
  ruleDraftProcessName?: string | null;
  onClearRuleDraft?: () => void;
}

type StartupSourceKind =
  | "HKCU_Run"
  | "StartupFolder"
  | "HKLM_Run"
  | "HKLM_Run32"
  | "TaskScheduler";
type StartupSortField = "name" | "command" | "source" | "status";
type ServiceSortField = "displayName" | "name" | "pid" | "status" | "startType";
type ServiceStartTypeFilter = "all" | "auto" | "manual" | "disabled" | "other";
type LockSortField = "appName" | "appType" | "pid";
type RuleSortField = "processName" | "priority" | "status";

const SVC_ROW_HEIGHT = 44;
const SVC_OVERSCAN = 8;

function getStartupSourceKind(entry: StartupEntry): StartupSourceKind {
  if (
    entry.registrySubkey === "TaskScheduler" ||
    entry.location === "Task Scheduler"
  ) {
    return "TaskScheduler";
  }
  if (entry.registrySubkey === "StartupFolder") return "StartupFolder";
  if (entry.registrySubkey === "HKLM_Run32") return "HKLM_Run32";
  if (entry.registrySubkey === "HKLM_Run") return "HKLM_Run";
  return "HKCU_Run";
}

function isStartupReadOnly(entry: StartupEntry): boolean {
  return getStartupSourceKind(entry) === "TaskScheduler";
}

function isStartupAdminRequired(entry: StartupEntry): boolean {
  const kind = getStartupSourceKind(entry);
  return kind === "HKLM_Run" || kind === "HKLM_Run32";
}

function serviceStatusRank(status: string): number {
  switch (status) {
    case "Aktiv":
      return 0;
    case "Startet...":
      return 1;
    case "Pausiert":
      return 2;
    case "Stoppt...":
      return 3;
    case "Gestoppt":
      return 4;
    default:
      return 5;
  }
}

function serviceStartTypeRank(startType?: string): number {
  switch (startType) {
    case "auto":
      return 0;
    case "manual":
      return 1;
    case "disabled":
      return 2;
    default:
      return 3;
  }
}

function rulePriorityRank(priority?: string | null): number {
  switch (priority) {
    case "high":
      return 5;
    case "above_normal":
      return 4;
    case "normal":
      return 3;
    case "below_normal":
      return 2;
    case "idle":
      return 1;
    default:
      return 0;
  }
}

interface SortHeaderButtonProps {
  label: string;
  active: boolean;
  asc: boolean;
  align?: "left" | "right";
  onClick: () => void;
}

const SortHeaderButton: React.FC<SortHeaderButtonProps> = ({
  label,
  active,
  asc,
  align = "left",
  onClick,
}) => (
  <button
    type="button"
    onClick={onClick}
    className={`inline-flex items-center gap-1 cursor-pointer select-none transition-colors hover:text-[var(--text-primary)] ${
      align === "right" ? "justify-end w-full" : "justify-start"
    }`}
    style={{ color: active ? "var(--text-primary)" : undefined }}
  >
    <span className="truncate">{label}</span>
    {active &&
      (asc ? (
        <ArrowUp className="w-3 h-3 shrink-0" />
      ) : (
        <ArrowDown className="w-3 h-3 shrink-0" />
      ))}
  </button>
);

export const SystemToolsView: React.FC<SystemToolsViewProps> = React.memo(
  ({
    activeSubTab,
    onSubTabChange,
    isElevated,
    onInspectPid,
    onActionFeedback,
    ruleDraftProcessName,
    onClearRuleDraft,
  }) => {
    const { t, language } = useI18n();
    const subTab = activeSubTab;
    const setSubTab = onSubTabChange;
    const timersRef = useRef<Set<number>>(new Set());

    useEffect(() => {
      return () => {
        for (const id of timersRef.current) {
          window.clearTimeout(id);
        }
        timersRef.current.clear();
      };
    }, []);

    const scheduleTimer = useCallback((fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        timersRef.current.delete(id);
        fn();
      }, ms);
      timersRef.current.add(id);
    }, []);

    // Startup state
    const [startupItems, setStartupItems] = useState<StartupEntry[]>([]);
    const [startupLoading, setStartupLoading] = useState(false);
    const [startupLoadedOnce, setStartupLoadedOnce] = useState(false);
    const [startupSearch, setStartupSearch] = useState("");
    const [startupStatusFilter, setStartupStatusFilter] = useState<
      "all" | "enabled" | "disabled"
    >("all");
    const [startupSourceFilter, setStartupSourceFilter] = useState<
      "all" | StartupSourceKind
    >("all");
    const [showReadOnlyStartup, setShowReadOnlyStartup] = useState(false);
    const [startupSortField, setStartupSortField] =
      useState<StartupSortField>("name");
    const [startupSortAsc, setStartupSortAsc] = useState(true);
    const [togglingStartupIds, setTogglingStartupIds] = useState<Set<string>>(
      () => new Set()
    );
    const pinnedStartupOrderRef = useRef<string[] | null>(null);
    const keepVisibleStartupIdsRef = useRef<Set<string>>(new Set());
    const [startupPinRev, setStartupPinRev] = useState(0);
    const startupScrollRef = useRef<HTMLDivElement>(null);

    // Services state
    const [services, setServices] = useState<ServiceEntry[]>([]);
    const [servicesLoading, setServicesLoading] = useState(false);
    const [servicesLoadedOnce, setServicesLoadedOnce] = useState(false);
    const [svcSearch, setSvcSearch] = useState("");
    const [svcFilter, setSvcFilter] = useState<"all" | "active" | "stopped">(
      "all"
    );
    const [svcStartTypeFilter, setSvcStartTypeFilter] =
      useState<ServiceStartTypeFilter>("all");
    const [svcSortField, setSvcSortField] =
      useState<ServiceSortField>("status");
    const [svcSortAsc, setSvcSortAsc] = useState(true);
    const [busyServices, setBusyServices] = useState<Set<string>>(
      () => new Set()
    );
    const pinnedServicesOrderRef = useRef<string[] | null>(null);
    const keepVisibleServicesRef = useRef<Set<string>>(new Set());
    const [svcPinRev, setSvcPinRev] = useState(0);
    const svcScrollRef = useRef<HTMLDivElement>(null);
    const [svcScrollTop, setSvcScrollTop] = useState(0);
    const [svcViewportHeight, setSvcViewportHeight] = useState(520);

    // File Lock Finder state
    const [filePath, setFilePath] = useState("");
    const [lockResults, setLockResults] = useState<FileLockEntry[] | null>(null);
    const [lockLoading, setLockLoading] = useState(false);
    const [isDraggingFile, setIsDraggingFile] = useState(false);
    const [lockSearch, setLockSearch] = useState("");
    const [lockSortField, setLockSortField] =
      useState<LockSortField>("appName");
    const [lockSortAsc, setLockSortAsc] = useState(true);

    // Process Rules state
    const [rules, setRules] = useState<ProcessRule[]>([]);
    const [rulesLoading, setRulesLoading] = useState(false);
    const [rulesLoadedOnce, setRulesLoadedOnce] = useState(false);
    const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
    const [ruleProcName, setRuleProcName] = useState("");
    const [rulePriority, setRulePriority] = useState<string>("");
    const [ruleEcoMode, setRuleEcoMode] = useState<string>("");
    const [ruleAlertCpu, setRuleAlertCpu] = useState<string>("");
    const [ruleAlertRam, setRuleAlertRam] = useState<string>("");
    const [ruleSearch, setRuleSearch] = useState("");
    const [ruleStatusFilter, setRuleStatusFilter] = useState<
      "all" | "active" | "disabled"
    >("all");
    const [ruleSortField, setRuleSortField] =
      useState<RuleSortField>("processName");
    const [ruleSortAsc, setRuleSortAsc] = useState(true);
    const pinnedRulesOrderRef = useRef<string[] | null>(null);
    const keepVisibleRuleIdsRef = useRef<Set<string>>(new Set());
    const [rulesPinRev, setRulesPinRev] = useState(0);

    const clearStartupPin = useCallback(() => {
      if (
        pinnedStartupOrderRef.current !== null ||
        keepVisibleStartupIdsRef.current.size > 0
      ) {
        pinnedStartupOrderRef.current = null;
        keepVisibleStartupIdsRef.current.clear();
        setStartupPinRev((v) => v + 1);
      }
    }, []);

    const clearServicesPin = useCallback(() => {
      if (
        pinnedServicesOrderRef.current !== null ||
        keepVisibleServicesRef.current.size > 0
      ) {
        pinnedServicesOrderRef.current = null;
        keepVisibleServicesRef.current.clear();
        setSvcPinRev((v) => v + 1);
      }
    }, []);

    const clearRulesPin = useCallback(() => {
      if (
        pinnedRulesOrderRef.current !== null ||
        keepVisibleRuleIdsRef.current.size > 0
      ) {
        pinnedRulesOrderRef.current = null;
        keepVisibleRuleIdsRef.current.clear();
        setRulesPinRev((v) => v + 1);
      }
    }, []);

    const loadStartup = useCallback(
      async (silent = false) => {
        if (!silent) setStartupLoading(true);
        try {
          const items = await api.getStartupEntries();
          setStartupItems(items);
          setStartupLoadedOnce(true);
        } catch (err) {
          onActionFeedback({ ok: false, message: String(err) });
        } finally {
          if (!silent) setStartupLoading(false);
        }
      },
      [onActionFeedback]
    );

    const loadServices = useCallback(
      async (silent = false) => {
        if (!silent) setServicesLoading(true);
        try {
          const list = await api.getServices();
          setServices(list);
          setServicesLoadedOnce(true);
        } catch (err) {
          onActionFeedback({ ok: false, message: String(err) });
        } finally {
          if (!silent) setServicesLoading(false);
        }
      },
      [onActionFeedback]
    );

    const loadRules = useCallback(async (silent = false) => {
      if (!silent) setRulesLoading(true);
      try {
        const list = await api.listProcessRules();
        setRules(list);
        setRulesLoadedOnce(true);
      } catch {
        setRules([]);
        setRulesLoadedOnce(true);
      } finally {
        if (!silent) setRulesLoading(false);
      }
    }, []);

    useEffect(() => {
      if (subTab === "startup") loadStartup(startupLoadedOnce);
      if (subTab === "services") loadServices(servicesLoadedOnce);
      if (subTab === "rules") loadRules(rulesLoadedOnce);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [subTab, loadStartup, loadServices, loadRules]);

    // Measure Services scroll container for virtualization
    useEffect(() => {
      if (subTab !== "services") return;
      const el = svcScrollRef.current;
      if (!el) return;
      const updateHeight = () => {
        if (el.clientHeight > 0) setSvcViewportHeight(el.clientHeight);
      };
      updateHeight();
      const ro = new ResizeObserver(updateHeight);
      ro.observe(el);
      return () => ro.disconnect();
    }, [subTab, servicesLoadedOnce]);

    // Pre-fill rule form when navigated from ProcessInspector
    useEffect(() => {
      if (!ruleDraftProcessName) return;
      setSubTab("rules");
      setEditingRuleId(null);
      setRuleProcName(ruleDraftProcessName);
      setRulePriority("");
      setRuleEcoMode("");
      setRuleAlertCpu("");
      setRuleAlertRam("");
      onClearRuleDraft?.();
    }, [ruleDraftProcessName, onClearRuleDraft, setSubTab]);

    const runFileLockCheck = useCallback(
      async (targetPath: string) => {
        if (!targetPath.trim()) return;
        setLockLoading(true);
        try {
          const results = await api.checkFileLocks(targetPath);
          setLockResults(results);
        } catch (err) {
          onActionFeedback({ ok: false, message: String(err) });
          setLockResults(null);
        } finally {
          setLockLoading(false);
        }
      },
      [onActionFeedback]
    );

    // Tauri native drag-and-drop for File Lock Finder tab
    useEffect(() => {
      if (subTab !== "filelock") return;
      let mounted = true;
      let unlisten: (() => void) | null = null;

      getCurrentWebview()
        .onDragDropEvent((event) => {
          if (!mounted) return;
          if (
            event.payload.type === "enter" ||
            event.payload.type === "over"
          ) {
            setIsDraggingFile(true);
          } else if (event.payload.type === "drop") {
            setIsDraggingFile(false);
            const first = event.payload.paths[0];
            if (first) {
              setFilePath(first);
              setLockSearch("");
              runFileLockCheck(first);
            }
          } else {
            setIsDraggingFile(false);
          }
        })
        .then((fn) => {
          if (mounted) unlisten = fn;
          else fn();
        })
        .catch(() => {});

      return () => {
        mounted = false;
        setIsDraggingFile(false);
        if (unlisten) unlisten();
      };
    }, [subTab, runFileLockCheck]);

    const getStartupSourceLabel = useCallback(
      (kind: StartupSourceKind): string => {
        switch (kind) {
          case "HKCU_Run":
            return t("tools.startup.source.hkcuRun");
          case "StartupFolder":
            return t("tools.startup.source.startupFolder");
          case "HKLM_Run":
            return t("tools.startup.source.hklmRun");
          case "HKLM_Run32":
            return t("tools.startup.source.hklmRun32");
          case "TaskScheduler":
            return t("tools.startup.source.taskScheduler");
        }
      },
      [t]
    );

    // Startup derived counts & filtered/sorted list
    const startupMeta = useMemo(() => {
      let readOnlyTotal = 0;
      const sourceCounts: Record<StartupSourceKind, number> = {
        HKCU_Run: 0,
        StartupFolder: 0,
        HKLM_Run: 0,
        HKLM_Run32: 0,
        TaskScheduler: 0,
      };
      const visibleBase: StartupEntry[] = [];

      for (const item of startupItems) {
        const kind = getStartupSourceKind(item);
        const ro = kind === "TaskScheduler";
        if (ro) readOnlyTotal++;
        if (ro && !showReadOnlyStartup) continue;
        sourceCounts[kind]++;
        visibleBase.push(item);
      }

      let enabledCount = 0;
      let disabledCount = 0;
      let statusBaseCount = 0;
      for (const item of visibleBase) {
        if (
          startupSourceFilter !== "all" &&
          getStartupSourceKind(item) !== startupSourceFilter
        ) {
          continue;
        }
        statusBaseCount++;
        if (item.enabled) enabledCount++;
        else disabledCount++;
      }

      const q = startupSearch.trim().toLowerCase();
      let hiddenReadOnlyMatches = 0;
      if (!showReadOnlyStartup && readOnlyTotal > 0) {
        if (!q) {
          hiddenReadOnlyMatches = readOnlyTotal;
        } else {
          for (const item of startupItems) {
            if (!isStartupReadOnly(item)) continue;
            const srcLabel = getStartupSourceLabel("TaskScheduler").toLowerCase();
            if (
              item.name.toLowerCase().includes(q) ||
              item.command.toLowerCase().includes(q) ||
              item.scope.toLowerCase().includes(q) ||
              srcLabel.includes(q)
            ) {
              hiddenReadOnlyMatches++;
            }
          }
        }
      }

      return {
        readOnlyTotal,
        sourceCounts,
        visibleBase,
        statusBaseCount,
        enabledCount,
        disabledCount,
        hiddenReadOnlyMatches,
      };
    }, [
      startupItems,
      showReadOnlyStartup,
      startupSourceFilter,
      startupSearch,
      getStartupSourceLabel,
    ]);

    const displayedStartupItems = useMemo(() => {
      const q = startupSearch.trim().toLowerCase();
      const kept = keepVisibleStartupIdsRef.current;

      const filtered = startupMeta.visibleBase.filter((item) => {
        const kind = getStartupSourceKind(item);
        if (startupSourceFilter !== "all" && kind !== startupSourceFilter) {
          return false;
        }
        if (!kept.has(item.id)) {
          if (startupStatusFilter === "enabled" && !item.enabled) return false;
          if (startupStatusFilter === "disabled" && item.enabled) return false;
        }
        if (!q) return true;
        const srcLabel = getStartupSourceLabel(kind).toLowerCase();
        const scopeLabel = localizeStartupScope(
          item.scope,
          language
        ).toLowerCase();
        return (
          item.name.toLowerCase().includes(q) ||
          item.command.toLowerCase().includes(q) ||
          item.location.toLowerCase().includes(q) ||
          srcLabel.includes(q) ||
          scopeLabel.includes(q)
        );
      });

      const pinned = pinnedStartupOrderRef.current;
      if (pinned && pinned.length > 0) {
        const idxMap = new Map(pinned.map((id, i) => [id, i]));
        return [...filtered].sort((a, b) => {
          const ia = idxMap.get(a.id) ?? 999999;
          const ib = idxMap.get(b.id) ?? 999999;
          if (ia !== ib) return ia - ib;
          return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        });
      }

      return [...filtered].sort((a, b) => {
        let cmp = 0;
        if (startupSortField === "name") {
          cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        } else if (startupSortField === "command") {
          cmp = a.command.localeCompare(b.command, undefined, {
            sensitivity: "base",
          });
        } else if (startupSortField === "source") {
          const sa = getStartupSourceLabel(getStartupSourceKind(a));
          const sb = getStartupSourceLabel(getStartupSourceKind(b));
          cmp = sa.localeCompare(sb, undefined, { sensitivity: "base" });
        } else if (startupSortField === "status") {
          // Enabled (1) vs Disabled (0); Read-only grouped after editable with same status
          const va = (a.enabled ? 2 : 0) + (isStartupReadOnly(a) ? 0 : 1);
          const vb = (b.enabled ? 2 : 0) + (isStartupReadOnly(b) ? 0 : 1);
          cmp = va - vb;
        }
        if (cmp === 0) {
          cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        }
        if (cmp === 0) {
          cmp = a.id.localeCompare(b.id);
        }
        return startupSortAsc ? cmp : -cmp;
      });
    }, [
      startupMeta.visibleBase,
      startupSearch,
      startupSourceFilter,
      startupStatusFilter,
      startupSortField,
      startupSortAsc,
      startupPinRev,
      getStartupSourceLabel,
      language,
    ]);

    const hasStartupFilters =
      startupSearch.trim() !== "" ||
      startupStatusFilter !== "all" ||
      startupSourceFilter !== "all";

    const resetStartupFilters = () => {
      clearStartupPin();
      setStartupSearch("");
      setStartupStatusFilter("all");
      setStartupSourceFilter("all");
      if (startupScrollRef.current) startupScrollRef.current.scrollTop = 0;
    };

    const toggleStartupSort = (field: StartupSortField) => {
      clearStartupPin();
      if (startupSortField === field) {
        setStartupSortAsc((prev) => !prev);
      } else {
        setStartupSortField(field);
        setStartupSortAsc(field !== "status");
      }
      if (startupScrollRef.current) startupScrollRef.current.scrollTop = 0;
    };

    const handleToggleStartup = async (entry: StartupEntry) => {
      if (isStartupReadOnly(entry) || togglingStartupIds.has(entry.id)) return;
      const nextEnabled = !entry.enabled;

      setTogglingStartupIds((prev) => {
        const next = new Set(prev);
        next.add(entry.id);
        return next;
      });

      try {
        const res = await api.toggleStartupEntry(
          entry.name,
          entry.registrySubkey,
          nextEnabled
        );
        onActionFeedback(res);
        if (res.ok) {
          // Pin current visual order and visibility so the row never jumps after toggling
          if (!pinnedStartupOrderRef.current) {
            pinnedStartupOrderRef.current = displayedStartupItems.map(
              (i) => i.id
            );
          }
          keepVisibleStartupIdsRef.current.add(entry.id);
          setStartupItems((prev) =>
            prev.map((item) =>
              item.id === entry.id ? { ...item, enabled: nextEnabled } : item
            )
          );
        }
      } catch (err) {
        onActionFeedback({ ok: false, message: String(err) });
      } finally {
        setTogglingStartupIds((prev) => {
          const next = new Set(prev);
          next.delete(entry.id);
          return next;
        });
      }
    };

    // Services derived counts & filtered/sorted list
    const servicesMeta = useMemo(() => {
      let activeCount = 0;
      let stoppedCount = 0;
      let autoCount = 0;
      let manualCount = 0;
      let disabledCount = 0;
      let otherStartCount = 0;

      for (const s of services) {
        if (s.status === "Aktiv") activeCount++;
        else if (s.status === "Gestoppt") stoppedCount++;

        if (s.startType === "auto") autoCount++;
        else if (s.startType === "manual") manualCount++;
        else if (s.startType === "disabled") disabledCount++;
        else otherStartCount++;
      }

      return {
        activeCount,
        stoppedCount,
        autoCount,
        manualCount,
        disabledCount,
        otherStartCount,
      };
    }, [services]);

    const displayedServices = useMemo(() => {
      const q = svcSearch.trim().toLowerCase();
      const kept = keepVisibleServicesRef.current;

      const filtered = services.filter((s) => {
        if (!kept.has(s.name)) {
          if (svcFilter === "active" && s.status !== "Aktiv") return false;
          if (svcFilter === "stopped" && s.status !== "Gestoppt") return false;
          if (svcStartTypeFilter !== "all") {
            const st =
              s.startType === "auto" ||
              s.startType === "manual" ||
              s.startType === "disabled"
                ? s.startType
                : "other";
            if (st !== svcStartTypeFilter) return false;
          }
        }
        if (!q) return true;
        return (
          s.displayName.toLowerCase().includes(q) ||
          s.name.toLowerCase().includes(q) ||
          (s.pid != null && s.pid > 0 && String(s.pid).includes(q))
        );
      });

      const pinned = pinnedServicesOrderRef.current;
      if (pinned && pinned.length > 0) {
        const idxMap = new Map(pinned.map((name, i) => [name, i]));
        return [...filtered].sort((a, b) => {
          const ia = idxMap.get(a.name) ?? 999999;
          const ib = idxMap.get(b.name) ?? 999999;
          if (ia !== ib) return ia - ib;
          return a.displayName.localeCompare(b.displayName, undefined, {
            sensitivity: "base",
          });
        });
      }

      return [...filtered].sort((a, b) => {
        let cmp = 0;
        if (svcSortField === "displayName") {
          cmp = a.displayName.localeCompare(b.displayName, undefined, {
            sensitivity: "base",
          });
        } else if (svcSortField === "name") {
          cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        } else if (svcSortField === "pid") {
          const aHas = a.pid != null && a.pid > 0;
          const bHas = b.pid != null && b.pid > 0;
          // Always keep services without PID at the bottom regardless of sort direction
          if (aHas !== bHas) return aHas ? -1 : 1;
          cmp = (a.pid ?? 0) - (b.pid ?? 0);
        } else if (svcSortField === "status") {
          cmp = serviceStatusRank(a.status) - serviceStatusRank(b.status);
        } else if (svcSortField === "startType") {
          cmp =
            serviceStartTypeRank(a.startType) -
            serviceStartTypeRank(b.startType);
        }
        if (cmp === 0) {
          cmp = a.displayName.localeCompare(b.displayName, undefined, {
            sensitivity: "base",
          });
        }
        if (cmp === 0) {
          cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        }
        return svcSortAsc ? cmp : -cmp;
      });
    }, [
      services,
      svcSearch,
      svcFilter,
      svcStartTypeFilter,
      svcSortField,
      svcSortAsc,
      svcPinRev,
    ]);

    // Virtualization window for Services
    const svcTotalHeight = displayedServices.length * SVC_ROW_HEIGHT;
    const svcStartIdx = Math.max(
      0,
      Math.floor(svcScrollTop / SVC_ROW_HEIGHT) - SVC_OVERSCAN
    );
    const svcEndIdx = Math.min(
      displayedServices.length,
      Math.ceil((svcScrollTop + svcViewportHeight) / SVC_ROW_HEIGHT) +
        SVC_OVERSCAN
    );
    const svcVisibleRows = displayedServices.slice(svcStartIdx, svcEndIdx);
    const svcOffsetY = svcStartIdx * SVC_ROW_HEIGHT;

    const resetSvcScroll = () => {
      if (svcScrollRef.current) svcScrollRef.current.scrollTop = 0;
      setSvcScrollTop(0);
    };

    const hasServiceFilters =
      svcSearch.trim() !== "" ||
      svcFilter !== "all" ||
      svcStartTypeFilter !== "all";

    const resetServiceFilters = () => {
      clearServicesPin();
      setSvcSearch("");
      setSvcFilter("all");
      setSvcStartTypeFilter("all");
      resetSvcScroll();
    };

    const toggleServiceSort = (field: ServiceSortField) => {
      clearServicesPin();
      if (svcSortField === field) {
        setSvcSortAsc((prev) => !prev);
      } else {
        setSvcSortField(field);
        setSvcSortAsc(true);
      }
      resetSvcScroll();
    };

    const handleControlService = async (
      name: string,
      action: "start" | "stop" | "restart"
    ) => {
      if (busyServices.has(name)) return;
      setBusyServices((prev) => {
        const next = new Set(prev);
        next.add(name);
        return next;
      });

      try {
        const res = await api.controlService(name, action);
        onActionFeedback(res);
        if (res.ok) {
          if (!pinnedServicesOrderRef.current) {
            pinnedServicesOrderRef.current = displayedServices.map(
              (s) => s.name
            );
          }
          keepVisibleServicesRef.current.add(name);
          scheduleTimer(() => loadServices(true), 500);
          scheduleTimer(() => loadServices(true), 1600);
        }
      } catch (err) {
        onActionFeedback({ ok: false, message: String(err) });
      } finally {
        setBusyServices((prev) => {
          const next = new Set(prev);
          next.delete(name);
          return next;
        });
      }
    };

    const handleServiceStartType = async (
      name: string,
      startType: "auto" | "manual" | "disabled"
    ) => {
      if (busyServices.has(name)) return;
      setBusyServices((prev) => {
        const next = new Set(prev);
        next.add(name);
        return next;
      });

      try {
        await api.setServiceStartType(name, startType);
        const label =
          startType === "auto"
            ? t("tools.services.startType.auto")
            : startType === "manual"
              ? t("tools.services.startType.manual")
              : t("tools.services.startType.disabled");
        onActionFeedback({
          ok: true,
          message: t("tools.services.startTypeSaved", { name, label }),
        });
        if (!pinnedServicesOrderRef.current) {
          pinnedServicesOrderRef.current = displayedServices.map((s) => s.name);
        }
        keepVisibleServicesRef.current.add(name);
        setServices((prev) =>
          prev.map((s) => (s.name === name ? { ...s, startType } : s))
        );
      } catch (err) {
        onActionFeedback({
          ok: false,
          message: t("tools.services.startTypeError", { err: String(err) }),
        });
      } finally {
        setBusyServices((prev) => {
          const next = new Set(prev);
          next.delete(name);
          return next;
        });
      }
    };

    // File Lock handlers & sorted/filtered results
    const handlePickAndCheckFile = useCallback(async () => {
      try {
        const picked = await api.pickFile();
        if (picked) {
          setFilePath(picked);
          setLockSearch("");
          runFileLockCheck(picked);
        }
      } catch (err) {
        onActionFeedback({ ok: false, message: String(err) });
      }
    }, [runFileLockCheck, onActionFeedback]);

    const handlePickAndCheckFolder = async () => {
      try {
        const picked = await api.pickFolder();
        if (picked) {
          setFilePath(picked);
          setLockSearch("");
          runFileLockCheck(picked);
        }
      } catch (err) {
        onActionFeedback({ ok: false, message: String(err) });
      }
    };

    const handlePasteFromClipboard = useCallback(async () => {
      try {
        const path = await api.readClipboardFilePath();
        if (path) {
          setFilePath(path);
          setLockSearch("");
          runFileLockCheck(path);
        } else {
          onActionFeedback({
            ok: false,
            message: t("tools.filelock.clipboardEmpty"),
          });
        }
      } catch (err) {
        onActionFeedback({ ok: false, message: String(err) });
      }
    }, [runFileLockCheck, onActionFeedback, t]);

    // Global Ctrl+V shortcut on File Lock Finder tab (reads Explorer CF_HDROP or text path)
    useEffect(() => {
      if (subTab !== "filelock") return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "v") return;
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
        handlePasteFromClipboard();
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }, [subTab, handlePasteFromClipboard]);

    const toggleLockSort = (field: LockSortField) => {
      if (lockSortField === field) {
        setLockSortAsc((prev) => !prev);
      } else {
        setLockSortField(field);
        setLockSortAsc(true);
      }
    };

    const displayedLockResults = useMemo(() => {
      if (!lockResults) return null;
      const q = lockSearch.trim().toLowerCase();
      const filtered = q
        ? lockResults.filter((lock) => {
            const locType = localizeFileLockAppType(
              lock.appType,
              language
            ).toLowerCase();
            return (
              lock.appName.toLowerCase().includes(q) ||
              lock.processName.toLowerCase().includes(q) ||
              lock.serviceShortName.toLowerCase().includes(q) ||
              locType.includes(q) ||
              String(lock.pid).includes(q)
            );
          })
        : lockResults;

      return [...filtered].sort((a, b) => {
        let cmp = 0;
        if (lockSortField === "appName") {
          cmp = a.appName.localeCompare(b.appName, undefined, {
            sensitivity: "base",
          });
        } else if (lockSortField === "appType") {
          cmp = localizeFileLockAppType(a.appType, language).localeCompare(
            localizeFileLockAppType(b.appType, language),
            undefined,
            { sensitivity: "base" }
          );
        } else if (lockSortField === "pid") {
          cmp = a.pid - b.pid;
        }
        if (cmp === 0) cmp = a.pid - b.pid;
        return lockSortAsc ? cmp : -cmp;
      });
    }, [lockResults, lockSearch, lockSortField, lockSortAsc, language]);

    // Rules handlers & filtered/sorted list
    const resetRuleForm = () => {
      setEditingRuleId(null);
      setRuleProcName("");
      setRulePriority("");
      setRuleEcoMode("");
      setRuleAlertCpu("");
      setRuleAlertRam("");
    };

    const editingExistingRule = useMemo(
      () =>
        editingRuleId
          ? rules.find((r) => r.id === editingRuleId)
          : undefined,
      [editingRuleId, rules]
    );

    const hasRuleConfig = useMemo(() => {
      const cpuNum = ruleAlertCpu.trim() ? Number(ruleAlertCpu) : null;
      const ramNum = ruleAlertRam.trim() ? Number(ruleAlertRam) : null;
      return Boolean(
        rulePriority ||
          ruleEcoMode ||
          (cpuNum != null && Number.isFinite(cpuNum) && cpuNum > 0) ||
          (ramNum != null && Number.isFinite(ramNum) && ramNum > 0) ||
          (editingExistingRule?.affinityMask &&
            editingExistingRule.affinityMask.trim() !== "")
      );
    }, [
      rulePriority,
      ruleEcoMode,
      ruleAlertCpu,
      ruleAlertRam,
      editingExistingRule,
    ]);

    const handleSaveRule = async (e: React.FormEvent) => {
      e.preventDefault();
      const procName = ruleProcName.trim();
      if (!procName || !hasRuleConfig) return;

      const parsedCpu = ruleAlertCpu.trim() ? Number(ruleAlertCpu) : null;
      const parsedRam = ruleAlertRam.trim() ? Number(ruleAlertRam) : null;

      const rule: ProcessRule = {
        id: editingRuleId ?? `rule-${Date.now()}`,
        processName: procName,
        enabled: editingExistingRule ? editingExistingRule.enabled : true,
        priority: rulePriority || null,
        ecoMode:
          ruleEcoMode === "on"
            ? true
            : ruleEcoMode === "off"
              ? false
              : null,
        affinityMask: editingExistingRule
          ? (editingExistingRule.affinityMask ?? null)
          : null,
        alertCpuPct:
          parsedCpu != null && Number.isFinite(parsedCpu) && parsedCpu > 0
            ? parsedCpu
            : null,
        alertRamMb:
          parsedRam != null && Number.isFinite(parsedRam) && parsedRam > 0
            ? parsedRam
            : null,
      };

      try {
        const updated = await api.saveProcessRule(rule);
        clearRulesPin();
        setRules(updated);
        resetRuleForm();
        onActionFeedback({
          ok: true,
          message: t("tools.rules.savedToast", { name: procName }),
        });
      } catch (err) {
        onActionFeedback({
          ok: false,
          message: t("tools.rules.saveError", { err: String(err) }),
        });
      }
    };

    const rulesMeta = useMemo(() => {
      let activeCount = 0;
      let disabledCount = 0;
      for (const r of rules) {
        if (r.enabled) activeCount++;
        else disabledCount++;
      }
      return { activeCount, disabledCount };
    }, [rules]);

    const displayedRules = useMemo(() => {
      const q = ruleSearch.trim().toLowerCase();
      const kept = keepVisibleRuleIdsRef.current;

      const filtered = rules.filter((r) => {
        if (!kept.has(r.id)) {
          if (ruleStatusFilter === "active" && !r.enabled) return false;
          if (ruleStatusFilter === "disabled" && r.enabled) return false;
        }
        if (!q) return true;
        return r.processName.toLowerCase().includes(q);
      });

      const pinned = pinnedRulesOrderRef.current;
      if (pinned && pinned.length > 0) {
        const idxMap = new Map(pinned.map((id, i) => [id, i]));
        return [...filtered].sort((a, b) => {
          const ia = idxMap.get(a.id) ?? 999999;
          const ib = idxMap.get(b.id) ?? 999999;
          if (ia !== ib) return ia - ib;
          return a.processName.localeCompare(b.processName, undefined, {
            sensitivity: "base",
          });
        });
      }

      return [...filtered].sort((a, b) => {
        let cmp = 0;
        if (ruleSortField === "processName") {
          cmp = a.processName.localeCompare(b.processName, undefined, {
            sensitivity: "base",
          });
        } else if (ruleSortField === "priority") {
          cmp = rulePriorityRank(a.priority) - rulePriorityRank(b.priority);
        } else if (ruleSortField === "status") {
          cmp = (a.enabled ? 1 : 0) - (b.enabled ? 1 : 0);
        }
        if (cmp === 0) {
          cmp = a.processName.localeCompare(b.processName, undefined, {
            sensitivity: "base",
          });
        }
        if (cmp === 0) cmp = a.id.localeCompare(b.id);
        return ruleSortAsc ? cmp : -cmp;
      });
    }, [rules, ruleSearch, ruleStatusFilter, ruleSortField, ruleSortAsc, rulesPinRev]);

    const toggleRuleSort = (field: RuleSortField) => {
      clearRulesPin();
      if (ruleSortField === field) {
        setRuleSortAsc((prev) => !prev);
      } else {
        setRuleSortField(field);
        setRuleSortAsc(field === "processName");
      }
    };

    const handleToggleRule = async (rule: ProcessRule) => {
      try {
        if (!pinnedRulesOrderRef.current) {
          pinnedRulesOrderRef.current = displayedRules.map((r) => r.id);
        }
        keepVisibleRuleIdsRef.current.add(rule.id);
        const updated = await api.saveProcessRule({
          ...rule,
          enabled: !rule.enabled,
        });
        setRules(updated);
      } catch (err) {
        onActionFeedback({ ok: false, message: String(err) });
      }
    };

    const handleDeleteRule = async (rule: ProcessRule) => {
      try {
        const updated = await api.deleteProcessRule(rule.id);
        setRules(updated);
        if (editingRuleId === rule.id) resetRuleForm();
        onActionFeedback({
          ok: true,
          message: t("tools.rules.deletedToast", { name: rule.processName }),
        });
      } catch (err) {
        onActionFeedback({ ok: false, message: String(err) });
      }
    };

    const handleEditRule = (rule: ProcessRule) => {
      setEditingRuleId(rule.id);
      setRuleProcName(rule.processName);
      setRulePriority(rule.priority ?? "");
      setRuleEcoMode(
        rule.ecoMode === true ? "on" : rule.ecoMode === false ? "off" : ""
      );
      setRuleAlertCpu(
        rule.alertCpuPct != null ? String(rule.alertCpuPct) : ""
      );
      setRuleAlertRam(rule.alertRamMb != null ? String(rule.alertRamMb) : "");
    };

    const handleManualRefresh = () => {
      if (subTab === "startup") {
        clearStartupPin();
        loadStartup(false);
      } else if (subTab === "services") {
        clearServicesPin();
        loadServices(false);
      } else if (subTab === "rules") {
        clearRulesPin();
        loadRules(false);
      }
    };

    const startupSourcePills = useMemo(() => {
      const pills: {
        id: "all" | StartupSourceKind;
        label: string;
        count?: number;
        color: string;
      }[] = [
        {
          id: "all",
          label: t("tools.startup.source.all"),
          color: "var(--accent-disk)",
        },
        {
          id: "HKCU_Run",
          label: t("tools.startup.source.hkcuRun"),
          count: startupMeta.sourceCounts.HKCU_Run,
          color: "var(--accent-cpu)",
        },
        {
          id: "StartupFolder",
          label: t("tools.startup.source.startupFolder"),
          count: startupMeta.sourceCounts.StartupFolder,
          color: "var(--accent-net)",
        },
        {
          id: "HKLM_Run",
          label: t("tools.startup.source.hklmRun"),
          count: startupMeta.sourceCounts.HKLM_Run,
          color: "var(--accent-disk)",
        },
      ];

      if (
        startupMeta.sourceCounts.HKLM_Run32 > 0 ||
        startupSourceFilter === "HKLM_Run32"
      ) {
        pills.push({
          id: "HKLM_Run32",
          label: t("tools.startup.source.hklmRun32"),
          count: startupMeta.sourceCounts.HKLM_Run32,
          color: "var(--accent-disk)",
        });
      }

      if (showReadOnlyStartup) {
        pills.push({
          id: "TaskScheduler",
          label: t("tools.startup.source.taskScheduler"),
          count: startupMeta.sourceCounts.TaskScheduler,
          color: "var(--accent-ram)",
        });
      }

      return pills;
    }, [t, startupMeta.sourceCounts, startupSourceFilter, showReadOnlyStartup]);

    return (
      <div className="flex flex-col h-full gap-3.5">
        {/* Sub-Navigation Pills */}
        <div className="flex items-center justify-between flex-wrap gap-2 shrink-0">
          <div
            className="flex items-center p-1 rounded-xl border gap-1 flex-wrap"
            style={{
              backgroundColor: "var(--bg-surface)",
              borderColor: "var(--border-subtle)",
            }}
          >
            {(
              [
                {
                  id: "startup",
                  label: t("tools.tab.startup"),
                  icon: <Rocket className="w-3.5 h-3.5" />,
                  color: "var(--accent-disk)",
                },
                {
                  id: "services",
                  label: t("tools.tab.services"),
                  icon: <Cog className="w-3.5 h-3.5" />,
                  color: "var(--accent-cpu)",
                },
                {
                  id: "filelock",
                  label: t("tools.tab.filelock"),
                  icon: <FileLock2 className="w-3.5 h-3.5" />,
                  color: "var(--accent-net)",
                },
                {
                  id: "rules",
                  label: t("tools.tab.rules"),
                  icon: <SlidersHorizontal className="w-3.5 h-3.5" />,
                  color: "var(--accent-ram)",
                },
              ] as const
            ).map((tabItem) => {
              const active = subTab === tabItem.id;
              return (
                <button
                  key={tabItem.id}
                  onClick={() => setSubTab(tabItem.id)}
                  className="relative flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                  style={{
                    color: active ? tabItem.color : "var(--text-secondary)",
                  }}
                >
                  {active && (
                    <motion.div
                      layoutId="toolsSubTabPill"
                      transition={{
                        type: "spring",
                        stiffness: 460,
                        damping: 34,
                      }}
                      className="absolute inset-0 rounded-lg"
                      style={{ backgroundColor: "var(--bg-surface-active)" }}
                    />
                  )}
                  <span className="relative z-10 flex items-center gap-2">
                    {tabItem.icon}
                    <span>{tabItem.label}</span>
                  </span>
                </button>
              );
            })}
          </div>

          {subTab !== "filelock" && (
            <button
              onClick={handleManualRefresh}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium cursor-pointer transition-[background-color,transform] duration-150 hover:bg-[var(--bg-surface-hover)] active:scale-95"
              style={{
                backgroundColor: "var(--bg-surface)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${
                  (subTab === "startup" && startupLoading) ||
                  (subTab === "services" && servicesLoading) ||
                  (subTab === "rules" && rulesLoading)
                    ? "animate-spin"
                    : ""
                }`}
              />
              {t("tools.refresh")}
            </button>
          )}
        </div>

        <motion.div
          key={subTab}
          initial={{ opacity: 0, y: 5 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.15, ease: "easeOut" }}
          className="flex-1 flex flex-col min-h-0"
        >
          {/* TAB 1: STARTUP APPS */}
          {subTab === "startup" && (
            <div className="flex flex-col flex-1 gap-2.5 overflow-hidden">
              {/* Row 1: Search + Status Filter + Read-only Toggle */}
              <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
                <div
                  className="flex items-center gap-2 px-3 py-2 rounded-xl border flex-1 min-w-[220px] max-w-md"
                  style={{
                    backgroundColor: "var(--bg-surface)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <Search
                    className="w-4 h-4 shrink-0"
                    style={{ color: "var(--text-muted)" }}
                  />
                  <input
                    value={startupSearch}
                    onChange={(e) => {
                      clearStartupPin();
                      setStartupSearch(e.target.value);
                    }}
                    placeholder={t("tools.startup.searchPlaceholder")}
                    className="bg-transparent outline-none text-xs flex-1"
                    style={{ color: "var(--text-primary)" }}
                  />
                  {startupSearch && (
                    <button
                      type="button"
                      onClick={() => {
                        clearStartupPin();
                        setStartupSearch("");
                      }}
                      className="p-0.5 rounded hover:bg-[var(--bg-surface-hover)] cursor-pointer"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {(
                    [
                      {
                        id: "all",
                        label: t("tools.startup.filter.all", {
                          count: startupMeta.statusBaseCount,
                        }),
                      },
                      {
                        id: "enabled",
                        label: t("tools.startup.filter.enabled", {
                          count: startupMeta.enabledCount,
                        }),
                      },
                      {
                        id: "disabled",
                        label: t("tools.startup.filter.disabled", {
                          count: startupMeta.disabledCount,
                        }),
                      },
                    ] as const
                  ).map((f) => {
                    const active = startupStatusFilter === f.id;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => {
                          clearStartupPin();
                          setStartupStatusFilter(f.id);
                        }}
                        className="px-2.5 py-1 rounded-full text-xs font-medium border cursor-pointer tabular-nums transition-colors"
                        style={{
                          backgroundColor: active
                            ? "var(--accent-disk-soft)"
                            : "var(--bg-surface)",
                          borderColor: active
                            ? "var(--accent-disk)"
                            : "var(--border-subtle)",
                          color: active
                            ? "var(--accent-disk)"
                            : "var(--text-secondary)",
                        }}
                      >
                        {f.label}
                      </button>
                    );
                  })}

                  {startupMeta.readOnlyTotal > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        clearStartupPin();
                        setShowReadOnlyStartup((prev) => {
                          const next = !prev;
                          if (!next && startupSourceFilter === "TaskScheduler") {
                            setStartupSourceFilter("all");
                          }
                          return next;
                        });
                      }}
                      title={t("tools.startup.showReadOnlyTooltip")}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border cursor-pointer tabular-nums transition-colors"
                      style={{
                        backgroundColor: showReadOnlyStartup
                          ? "var(--accent-ram-soft)"
                          : "var(--bg-surface)",
                        borderColor: showReadOnlyStartup
                          ? "var(--accent-ram)"
                          : "var(--border-subtle)",
                        color: showReadOnlyStartup
                          ? "var(--accent-ram)"
                          : "var(--text-muted)",
                      }}
                    >
                      {showReadOnlyStartup ? (
                        <Eye className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <EyeSlash className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span>
                        {t("tools.startup.showReadOnly", {
                          count: startupMeta.readOnlyTotal,
                        })}
                      </span>
                    </button>
                  )}
                </div>
              </div>

              {/* Row 2: Source Filter Pills + Counter */}
              <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  {startupSourcePills.map((pill) => {
                    const active = startupSourceFilter === pill.id;
                    return (
                      <button
                        key={pill.id}
                        type="button"
                        onClick={() => {
                          clearStartupPin();
                          setStartupSourceFilter(pill.id);
                        }}
                        className="px-2.5 py-1 rounded-full text-[11px] font-medium border cursor-pointer tabular-nums transition-colors"
                        style={{
                          backgroundColor: active
                            ? `color-mix(in srgb, ${pill.color} 14%, transparent)`
                            : "var(--bg-surface)",
                          borderColor: active
                            ? `color-mix(in srgb, ${pill.color} 45%, transparent)`
                            : "var(--border-subtle)",
                          color: active ? pill.color : "var(--text-secondary)",
                        }}
                      >
                        {pill.count !== undefined
                          ? `${pill.label} (${pill.count})`
                          : pill.label}
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-2 text-[11px] tabular-nums">
                  {hasStartupFilters && (
                    <button
                      type="button"
                      onClick={resetStartupFilters}
                      className="hover:underline cursor-pointer font-medium"
                      style={{ color: "var(--accent-disk)" }}
                    >
                      {t("tools.resetFilters")}
                    </button>
                  )}
                  <span style={{ color: "var(--text-muted)" }}>
                    {t("tools.showingCount", {
                      shown: displayedStartupItems.length,
                      total: startupMeta.visibleBase.length,
                    })}
                  </span>
                </div>
              </div>

              {/* Startup Table */}
              <div className="fluent-card flex-1 flex flex-col overflow-hidden">
                <div
                  className="grid grid-cols-[minmax(180px,1fr)_minmax(220px,1.5fr)_165px_96px] items-center gap-3 px-4 py-2.5 border-b text-[11px] font-semibold uppercase tracking-wider shrink-0"
                  style={{
                    borderColor: "var(--border-subtle)",
                    backgroundColor: "var(--bg-subtle)",
                    color: "var(--text-muted)",
                  }}
                >
                  <SortHeaderButton
                    label={t("tools.startup.col.program")}
                    active={startupSortField === "name"}
                    asc={startupSortAsc}
                    onClick={() => toggleStartupSort("name")}
                  />
                  <SortHeaderButton
                    label={t("tools.startup.col.command")}
                    active={startupSortField === "command"}
                    asc={startupSortAsc}
                    onClick={() => toggleStartupSort("command")}
                  />
                  <SortHeaderButton
                    label={t("tools.startup.col.scope")}
                    active={startupSortField === "source"}
                    asc={startupSortAsc}
                    onClick={() => toggleStartupSort("source")}
                  />
                  <SortHeaderButton
                    label={t("tools.startup.col.status")}
                    active={startupSortField === "status"}
                    asc={startupSortAsc}
                    align="right"
                    onClick={() => toggleStartupSort("status")}
                  />
                </div>

                <div ref={startupScrollRef} className="flex-1 overflow-y-auto">
                  {startupLoading && !startupLoadedOnce ? (
                    <div
                      className="p-8 text-center text-xs"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("tools.startup.loading")}
                    </div>
                  ) : displayedStartupItems.length === 0 ? (
                    <div
                      className="p-8 text-center text-xs flex flex-col items-center gap-2.5"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <span>
                        {startupItems.length === 0
                          ? t("tools.startup.empty")
                          : t("tools.startup.emptyFiltered")}
                      </span>
                      <div className="flex items-center gap-2 flex-wrap justify-center">
                        {hasStartupFilters && (
                          <button
                            type="button"
                            onClick={resetStartupFilters}
                            className="px-3 py-1 rounded-lg border text-xs font-medium cursor-pointer hover:bg-[var(--bg-surface-hover)]"
                            style={{
                              borderColor: "var(--border-subtle)",
                              color: "var(--text-primary)",
                            }}
                          >
                            {t("tools.resetFilters")}
                          </button>
                        )}
                        {!showReadOnlyStartup &&
                          startupMeta.hiddenReadOnlyMatches > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                clearStartupPin();
                                setShowReadOnlyStartup(true);
                              }}
                              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg border text-xs font-medium cursor-pointer"
                              style={{
                                backgroundColor: "var(--accent-ram-soft)",
                                borderColor: "var(--accent-ram)",
                                color: "var(--accent-ram)",
                              }}
                            >
                              <Eye className="w-3.5 h-3.5" />
                              {t("tools.startup.hiddenReadOnlyHint", {
                                count: startupMeta.hiddenReadOnlyMatches,
                              })}{" "}
                              — {t("tools.startup.showReadOnlyAction")}
                            </button>
                          )}
                      </div>
                    </div>
                  ) : (
                    displayedStartupItems.map((item) => {
                      const sourceKind = getStartupSourceKind(item);
                      const readOnly = sourceKind === "TaskScheduler";
                      const needsAdmin =
                        isElevated === false && isStartupAdminRequired(item);
                      const isBusy = togglingStartupIds.has(item.id);
                      const sourceLabel = getStartupSourceLabel(sourceKind);
                      const badgeBg =
                        sourceKind === "TaskScheduler"
                          ? "var(--accent-ram-soft)"
                          : sourceKind === "StartupFolder"
                            ? "var(--accent-net-soft)"
                            : sourceKind === "HKCU_Run"
                              ? "var(--accent-cpu-soft)"
                              : "var(--accent-disk-soft)";
                      const badgeColor =
                        sourceKind === "TaskScheduler"
                          ? "var(--accent-ram)"
                          : sourceKind === "StartupFolder"
                            ? "var(--accent-net)"
                            : sourceKind === "HKCU_Run"
                              ? "var(--accent-cpu)"
                              : "var(--accent-disk)";

                      return (
                        <div
                          key={item.id}
                          className="h-[44px] box-border grid grid-cols-[minmax(180px,1fr)_minmax(220px,1.5fr)_165px_96px] items-center gap-3 px-4 border-b text-xs hover:bg-[var(--bg-surface-hover)] transition-colors"
                          style={{ borderColor: "var(--border-subtle)" }}
                        >
                          <div
                            className="font-semibold truncate"
                            title={item.name}
                          >
                            {item.name}
                          </div>
                          <div
                            className="font-mono text-[11px] truncate"
                            style={{ color: "var(--text-muted)" }}
                            title={item.command}
                          >
                            {item.command}
                          </div>
                          <div className="flex items-center gap-1 overflow-hidden">
                            <span
                              className="text-[10px] font-semibold px-2 py-0.5 rounded-full whitespace-nowrap truncate inline-flex items-center gap-1"
                              style={{
                                backgroundColor: badgeBg,
                                color: badgeColor,
                              }}
                              title={`${item.location} · ${localizeStartupScope(
                                item.scope,
                                language
                              )}`}
                            >
                              {readOnly && (
                                <Lock className="w-2.5 h-2.5 shrink-0" />
                              )}
                              <span className="truncate">{sourceLabel}</span>
                            </span>
                          </div>
                          <div className="flex items-center justify-end gap-1.5">
                            {needsAdmin && (
                              <span
                                title={t("tools.startup.adminRequiredTooltip")}
                                className="inline-flex items-center"
                                style={{ color: "var(--accent-disk)" }}
                              >
                                <Shield className="w-3.5 h-3.5 opacity-80" />
                              </span>
                            )}
                            <button
                              type="button"
                              disabled={readOnly || isBusy}
                              onClick={() => handleToggleStartup(item)}
                              className="w-10 h-5.5 rounded-full p-0.5 transition-colors duration-200 flex items-center cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed shrink-0"
                              style={{
                                backgroundColor: item.enabled
                                  ? "var(--accent-gpu)"
                                  : "var(--border-strong)",
                              }}
                              title={
                                readOnly
                                  ? t("tools.startup.taskSchedulerTooltip")
                                  : item.enabled
                                    ? t("tools.startup.disable")
                                    : t("tools.startup.enable")
                              }
                            >
                              <span
                                className="w-4.5 h-4.5 rounded-full bg-white shadow-sm block transition-transform duration-200 ease-out"
                                style={{
                                  transform: item.enabled
                                    ? "translateX(18px)"
                                    : "translateX(0px)",
                                }}
                              />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: WINDOWS SERVICES */}
          {subTab === "services" && (
            <div className="flex flex-col flex-1 gap-2.5 overflow-hidden">
              {/* Row 1: Search + Status Filter */}
              <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
                <div
                  className="flex items-center gap-2 px-3 py-2 rounded-xl border flex-1 min-w-[220px] max-w-md"
                  style={{
                    backgroundColor: "var(--bg-surface)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <Search
                    className="w-4 h-4 shrink-0"
                    style={{ color: "var(--text-muted)" }}
                  />
                  <input
                    value={svcSearch}
                    onChange={(e) => {
                      clearServicesPin();
                      setSvcSearch(e.target.value);
                      resetSvcScroll();
                    }}
                    placeholder={t("tools.services.searchPlaceholder")}
                    className="bg-transparent outline-none text-xs flex-1"
                    style={{ color: "var(--text-primary)" }}
                  />
                  {svcSearch && (
                    <button
                      type="button"
                      onClick={() => {
                        clearServicesPin();
                        setSvcSearch("");
                        resetSvcScroll();
                      }}
                      className="p-0.5 rounded hover:bg-[var(--bg-surface-hover)] cursor-pointer"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {(
                    [
                      {
                        id: "all",
                        label: t("tools.services.filter.all", {
                          count: services.length,
                        }),
                      },
                      {
                        id: "active",
                        label: t("tools.services.filter.active", {
                          count: servicesMeta.activeCount,
                        }),
                      },
                      {
                        id: "stopped",
                        label: t("tools.services.filter.stopped", {
                          count: servicesMeta.stoppedCount,
                        }),
                      },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => {
                        clearServicesPin();
                        setSvcFilter(f.id);
                        resetSvcScroll();
                      }}
                      className="px-2.5 py-1 rounded-full text-xs font-medium border cursor-pointer tabular-nums transition-colors"
                      style={{
                        backgroundColor:
                          svcFilter === f.id
                            ? "var(--accent-cpu-soft)"
                            : "var(--bg-surface)",
                        borderColor:
                          svcFilter === f.id
                            ? "var(--accent-cpu)"
                            : "var(--border-subtle)",
                        color:
                          svcFilter === f.id
                            ? "var(--accent-cpu)"
                            : "var(--text-secondary)",
                      }}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Row 2: Start Type Filter Pills + Counter */}
              <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  {(
                    [
                      {
                        id: "all",
                        label: t("tools.services.startTypeFilter.all"),
                        color: "var(--accent-cpu)",
                        show: true,
                      },
                      {
                        id: "auto",
                        label: t("tools.services.startTypeFilter.auto", {
                          count: servicesMeta.autoCount,
                        }),
                        color: "var(--accent-gpu)",
                        show: true,
                      },
                      {
                        id: "manual",
                        label: t("tools.services.startTypeFilter.manual", {
                          count: servicesMeta.manualCount,
                        }),
                        color: "var(--accent-net)",
                        show: true,
                      },
                      {
                        id: "disabled",
                        label: t("tools.services.startTypeFilter.disabled", {
                          count: servicesMeta.disabledCount,
                        }),
                        color: "var(--accent-disk)",
                        show: true,
                      },
                      {
                        id: "other",
                        label: t("tools.services.startTypeFilter.other", {
                          count: servicesMeta.otherStartCount,
                        }),
                        color: "var(--accent-ram)",
                        show:
                          servicesMeta.otherStartCount > 0 ||
                          svcStartTypeFilter === "other",
                      },
                    ] as const
                  )
                    .filter((p) => p.show)
                    .map((pill) => {
                      const active = svcStartTypeFilter === pill.id;
                      return (
                        <button
                          key={pill.id}
                          type="button"
                          onClick={() => {
                            clearServicesPin();
                            setSvcStartTypeFilter(pill.id);
                            resetSvcScroll();
                          }}
                          className="px-2.5 py-1 rounded-full text-[11px] font-medium border cursor-pointer tabular-nums transition-colors"
                          style={{
                            backgroundColor: active
                              ? `color-mix(in srgb, ${pill.color} 14%, transparent)`
                              : "var(--bg-surface)",
                            borderColor: active
                              ? `color-mix(in srgb, ${pill.color} 45%, transparent)`
                              : "var(--border-subtle)",
                            color: active
                              ? pill.color
                              : "var(--text-secondary)",
                          }}
                        >
                          {pill.label}
                        </button>
                      );
                    })}
                </div>

                <div className="flex items-center gap-2 text-[11px] tabular-nums">
                  {hasServiceFilters && (
                    <button
                      type="button"
                      onClick={resetServiceFilters}
                      className="hover:underline cursor-pointer font-medium"
                      style={{ color: "var(--accent-cpu)" }}
                    >
                      {t("tools.resetFilters")}
                    </button>
                  )}
                  <span style={{ color: "var(--text-muted)" }}>
                    {t("tools.showingCount", {
                      shown: displayedServices.length,
                      total: services.length,
                    })}
                  </span>
                </div>
              </div>

              {/* Virtualized Services Table */}
              <div className="fluent-card flex-1 flex flex-col overflow-hidden">
                <div
                  className="grid grid-cols-[minmax(180px,1.4fr)_minmax(120px,1fr)_86px_92px_124px_90px] items-center gap-2.5 px-4 py-2.5 border-b text-[11px] font-semibold uppercase tracking-wider shrink-0"
                  style={{
                    borderColor: "var(--border-subtle)",
                    backgroundColor: "var(--bg-subtle)",
                    color: "var(--text-muted)",
                  }}
                >
                  <SortHeaderButton
                    label={t("tools.services.col.displayName")}
                    active={svcSortField === "displayName"}
                    asc={svcSortAsc}
                    onClick={() => toggleServiceSort("displayName")}
                  />
                  <SortHeaderButton
                    label={t("tools.services.col.name")}
                    active={svcSortField === "name"}
                    asc={svcSortAsc}
                    onClick={() => toggleServiceSort("name")}
                  />
                  <SortHeaderButton
                    label="PID"
                    active={svcSortField === "pid"}
                    asc={svcSortAsc}
                    onClick={() => toggleServiceSort("pid")}
                  />
                  <SortHeaderButton
                    label={t("tools.services.col.status")}
                    active={svcSortField === "status"}
                    asc={svcSortAsc}
                    onClick={() => toggleServiceSort("status")}
                  />
                  <SortHeaderButton
                    label={t("tools.services.col.startType")}
                    active={svcSortField === "startType"}
                    asc={svcSortAsc}
                    onClick={() => toggleServiceSort("startType")}
                  />
                  <span className="text-right">
                    {t("tools.services.col.controls")}
                  </span>
                </div>

                <div
                  ref={svcScrollRef}
                  onScroll={(e) => setSvcScrollTop(e.currentTarget.scrollTop)}
                  className="flex-1 overflow-y-auto"
                >
                  {servicesLoading && !servicesLoadedOnce ? (
                    <div
                      className="p-8 text-center text-xs"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("tools.services.loading")}
                    </div>
                  ) : displayedServices.length === 0 ? (
                    <div
                      className="p-8 text-center text-xs flex flex-col items-center gap-2"
                      style={{ color: "var(--text-muted)" }}
                    >
                      <span>{t("tools.services.empty")}</span>
                      {hasServiceFilters && (
                        <button
                          type="button"
                          onClick={resetServiceFilters}
                          className="px-3 py-1 rounded-lg border text-xs font-medium cursor-pointer hover:bg-[var(--bg-surface-hover)]"
                          style={{
                            borderColor: "var(--border-subtle)",
                            color: "var(--text-primary)",
                          }}
                        >
                          {t("tools.resetFilters")}
                        </button>
                      )}
                    </div>
                  ) : (
                    <div
                      style={{ height: svcTotalHeight, position: "relative" }}
                    >
                      <div
                        style={{
                          transform: `translateY(${svcOffsetY}px)`,
                          willChange: "transform",
                        }}
                      >
                        {svcVisibleRows.map((svc) => {
                          const normalizedStartType =
                            svc.startType === "auto" ||
                            svc.startType === "manual" ||
                            svc.startType === "disabled"
                              ? svc.startType
                              : "";
                          const isBusy = busyServices.has(svc.name);
                          return (
                            <div
                              key={svc.name}
                              className="group h-[44px] box-border grid grid-cols-[minmax(180px,1.4fr)_minmax(120px,1fr)_86px_92px_124px_90px] items-center gap-2.5 px-4 border-b text-xs hover:bg-[var(--bg-surface-hover)] transition-colors"
                              style={{ borderColor: "var(--border-subtle)" }}
                            >
                              <div
                                className="font-medium truncate"
                                title={svc.displayName}
                              >
                                {svc.displayName}
                              </div>
                              <div
                                className="font-mono text-[11px] truncate"
                                style={{ color: "var(--text-muted)" }}
                                title={svc.name}
                              >
                                {svc.name}
                              </div>
                              <div>
                                {svc.pid != null && svc.pid > 0 ? (
                                  <button
                                    type="button"
                                    onClick={() => onInspectPid(svc.pid!)}
                                    className="px-1.5 py-0.5 rounded-md text-[10px] font-mono font-semibold tabular-nums cursor-pointer hover:underline"
                                    style={{
                                      backgroundColor: "var(--accent-cpu-soft)",
                                      color: "var(--accent-cpu)",
                                    }}
                                    title={t("tools.services.inspectTooltip", {
                                      pid: svc.pid,
                                    })}
                                  >
                                    PID {svc.pid}
                                  </button>
                                ) : (
                                  <span
                                    className="text-[11px]"
                                    style={{ color: "var(--text-muted)" }}
                                  >
                                    –
                                  </span>
                                )}
                              </div>
                              <div>
                                <span
                                  className="text-[10px] font-semibold px-2 py-0.5 rounded-full whitespace-nowrap"
                                  style={{
                                    backgroundColor:
                                      svc.status === "Aktiv"
                                        ? "var(--accent-gpu-soft)"
                                        : svc.status === "Startet..." ||
                                            svc.status === "Stoppt..." ||
                                            svc.status === "Pausiert"
                                          ? "var(--accent-disk-soft)"
                                          : "var(--bg-subtle)",
                                    color:
                                      svc.status === "Aktiv"
                                        ? "var(--accent-gpu)"
                                        : svc.status === "Startet..." ||
                                            svc.status === "Stoppt..." ||
                                            svc.status === "Pausiert"
                                          ? "var(--accent-disk)"
                                          : "var(--text-muted)",
                                  }}
                                >
                                  {localizeServiceStatus(svc.status, language)}
                                </span>
                              </div>
                              <div>
                                <select
                                  value={normalizedStartType}
                                  disabled={isBusy}
                                  onChange={(e) => {
                                    const val = e.target.value as
                                      | "auto"
                                      | "manual"
                                      | "disabled";
                                    if (val)
                                      handleServiceStartType(svc.name, val);
                                  }}
                                  aria-label={t(
                                    "tools.services.startTypeAria",
                                    {
                                      name: svc.name,
                                    }
                                  )}
                                  className="w-full px-2 py-1 rounded-lg text-[11px] border outline-none cursor-pointer disabled:opacity-50"
                                  style={{
                                    backgroundColor: "var(--bg-surface-solid)",
                                    borderColor: "var(--border-subtle)",
                                    color: "var(--text-secondary)",
                                  }}
                                >
                                  {!normalizedStartType && (
                                    <option value="" disabled>
                                      {t("tools.services.startTypePlaceholder")}
                                    </option>
                                  )}
                                  <option value="auto">
                                    {t("tools.services.startType.auto")}
                                  </option>
                                  <option value="manual">
                                    {t("tools.services.startType.manual")}
                                  </option>
                                  <option value="disabled">
                                    {t("tools.services.startType.disabled")}
                                  </option>
                                </select>
                              </div>
                              <div className="flex items-center justify-end gap-1 opacity-75 group-hover:opacity-100">
                                {svc.status !== "Aktiv" ? (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() =>
                                      handleControlService(svc.name, "start")
                                    }
                                    className="p-1.5 rounded-lg hover:bg-emerald-500/15 text-emerald-500 cursor-pointer disabled:opacity-40"
                                    title={t("tools.services.start")}
                                  >
                                    <Play className="w-3.5 h-3.5" />
                                  </button>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() =>
                                        handleControlService(
                                          svc.name,
                                          "restart"
                                        )
                                      }
                                      className="p-1.5 rounded-lg hover:bg-sky-500/15 text-sky-500 cursor-pointer disabled:opacity-40"
                                      title={t("tools.services.restart")}
                                    >
                                      <RotateCw
                                        className={`w-3.5 h-3.5 ${
                                          isBusy ? "animate-spin" : ""
                                        }`}
                                      />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() =>
                                        handleControlService(svc.name, "stop")
                                      }
                                      className="p-1.5 rounded-lg hover:bg-red-500/15 text-red-500 cursor-pointer disabled:opacity-40"
                                      title={t("tools.services.stop")}
                                    >
                                      <Square className="w-3.5 h-3.5" />
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: FILE LOCK FINDER v2 (File + Folder + Drag & Drop) */}
          {subTab === "filelock" && (
            <div className="flex-1 overflow-y-auto min-h-0 pr-0.5">
              <div className="fluent-card p-6 flex flex-col gap-5 max-w-4xl">
                <div className="flex items-start gap-3">
                  <div
                    className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 duotone-glass-badge"
                    style={{
                      backgroundColor: "var(--accent-net-soft)",
                      color: "var(--accent-net)",
                    }}
                  >
                    <FileLock2 className="w-5.5 h-5.5" />
                  </div>
                  <div>
                    <h3 className="text-base font-semibold">
                      {t("tools.filelock.title")}
                    </h3>
                    <p
                      className="text-xs mt-1"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {t("tools.filelock.desc")}
                    </p>
                  </div>
                </div>

                {/* Drag & Drop Zone (or clear UIPI notice when running elevated) */}
                {isElevated ? (
                  <div
                    className="rounded-xl border px-4 py-3 text-xs flex items-start gap-2.5"
                    style={{
                      borderColor: "rgba(245, 158, 11, 0.35)",
                      backgroundColor: "rgba(245, 158, 11, 0.08)",
                    }}
                  >
                    <Shield className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
                    <div className="min-w-0">
                      <div
                        className="font-semibold"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {t("tools.filelock.adminNoticeTitle")}
                      </div>
                      <div
                        className="text-[11px] mt-0.5"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {t("tools.filelock.adminNoticeDesc")}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div
                    onClick={handlePickAndCheckFile}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        handlePickAndCheckFile();
                      }
                    }}
                    className={`rounded-xl border-2 border-dashed px-4 py-5 text-xs flex items-center justify-center gap-2.5 transition-[background-color,border-color,color,transform] duration-150 cursor-pointer hover:bg-[var(--bg-surface-hover)] ${
                      isDraggingFile ? "scale-[1.01]" : ""
                    }`}
                    style={{
                      borderColor: isDraggingFile
                        ? "var(--accent-net)"
                        : "var(--border-strong)",
                      backgroundColor: isDraggingFile
                        ? "var(--accent-net-soft)"
                        : "var(--bg-subtle)",
                      color: isDraggingFile
                        ? "var(--accent-net)"
                        : "var(--text-secondary)",
                    }}
                  >
                    <Upload
                      className="w-4 h-4 shrink-0"
                      style={{ color: "var(--accent-net)" }}
                    />
                    <span>
                      {isDraggingFile
                        ? t("tools.filelock.dropActive")
                        : t("tools.filelock.dropIdle")}
                    </span>
                  </div>
                )}

                <div className="flex items-center gap-2 flex-wrap">
                  <div
                    className="flex items-center gap-2 flex-1 min-w-[220px] px-3.5 py-2.5 rounded-xl border"
                    style={{
                      backgroundColor: "var(--bg-subtle)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <input
                      value={filePath}
                      onChange={(e) => setFilePath(e.target.value)}
                      onPaste={(e) => {
                        if (!e.clipboardData.getData("text")) {
                          e.preventDefault();
                          handlePasteFromClipboard();
                        }
                      }}
                      onKeyDown={(e) =>
                        e.key === "Enter" && runFileLockCheck(filePath)
                      }
                      placeholder={t("tools.filelock.placeholder")}
                      className="flex-1 bg-transparent text-xs font-mono outline-none min-w-0"
                      style={{ color: "var(--text-primary)" }}
                    />
                    {filePath && (
                      <button
                        type="button"
                        onClick={() => {
                          setFilePath("");
                          setLockResults(null);
                          setLockSearch("");
                        }}
                        className="p-0.5 rounded hover:bg-[var(--bg-surface-hover)] cursor-pointer shrink-0"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={handlePickAndCheckFile}
                    className="px-3 py-2.5 rounded-xl border text-xs font-semibold flex items-center gap-1.5 cursor-pointer hover:bg-[var(--bg-surface-hover)]"
                    style={{
                      backgroundColor: "var(--bg-surface-solid)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <FolderSearch className="w-4 h-4" />
                    {t("tools.filelock.pickFile")}
                  </button>
                  <button
                    type="button"
                    onClick={handlePickAndCheckFolder}
                    className="px-3 py-2.5 rounded-xl border text-xs font-semibold flex items-center gap-1.5 cursor-pointer hover:bg-[var(--bg-surface-hover)]"
                    style={{
                      backgroundColor: "var(--bg-surface-solid)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <FolderOpen className="w-4 h-4" />
                    {t("tools.filelock.pickFolder")}
                  </button>
                  <button
                    type="button"
                    onClick={handlePasteFromClipboard}
                    disabled={lockLoading}
                    title={t("tools.filelock.pasteClipboardTooltip")}
                    className="px-3 py-2.5 rounded-xl border text-xs font-semibold flex items-center gap-1.5 cursor-pointer hover:bg-[var(--bg-surface-hover)] disabled:opacity-40"
                    style={{
                      backgroundColor: "var(--bg-surface-solid)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <ClipboardText className="w-4 h-4" />
                    {t("tools.filelock.pasteClipboard")}
                  </button>
                  <button
                    type="button"
                    onClick={() => runFileLockCheck(filePath)}
                    disabled={lockLoading || !filePath.trim()}
                    className="px-4 py-2.5 rounded-xl text-xs font-semibold text-white cursor-pointer disabled:opacity-40"
                    style={{ backgroundColor: "var(--accent-net)" }}
                  >
                    {lockLoading
                      ? t("tools.filelock.checking")
                      : t("tools.filelock.check")}
                  </button>
                </div>

                {displayedLockResults !== null && lockResults !== null && (
                  <motion.div
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.16, ease: "easeOut" }}
                    className={`flex flex-col gap-2.5 transition-opacity ${
                      lockLoading ? "opacity-60" : ""
                    }`}
                  >
                    {lockResults.length === 0 ? (
                      <div
                        className="p-4 rounded-xl border flex items-center justify-between gap-2.5 text-xs font-medium"
                        style={{
                          backgroundColor: "var(--accent-gpu-soft)",
                          borderColor: "var(--accent-gpu)",
                          color: "var(--accent-gpu)",
                        }}
                      >
                        <div className="flex items-center gap-2.5">
                          <CheckCircle2 className="w-4 h-4 shrink-0" />
                          <span>{t("tools.filelock.free")}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => runFileLockCheck(filePath)}
                          disabled={lockLoading}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer hover:opacity-85"
                          style={{ backgroundColor: "var(--bg-surface)" }}
                        >
                          <RefreshCw
                            className={`w-3 h-3 ${
                              lockLoading ? "animate-spin" : ""
                            }`}
                          />
                          {t("tools.filelock.rescan")}
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div
                            className="text-xs font-semibold"
                            style={{ color: "var(--accent-danger)" }}
                          >
                            {t("tools.filelock.found", {
                              count: lockResults.length,
                            })}
                          </div>
                          <div className="flex items-center gap-2">
                            {lockResults.length > 3 && (
                              <div
                                className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs"
                                style={{
                                  backgroundColor: "var(--bg-subtle)",
                                  borderColor: "var(--border-subtle)",
                                }}
                              >
                                <Search
                                  className="w-3.5 h-3.5 shrink-0"
                                  style={{ color: "var(--text-muted)" }}
                                />
                                <input
                                  value={lockSearch}
                                  onChange={(e) =>
                                    setLockSearch(e.target.value)
                                  }
                                  placeholder={t(
                                    "tools.filelock.filterPlaceholder"
                                  )}
                                  className="bg-transparent outline-none text-xs w-44"
                                  style={{ color: "var(--text-primary)" }}
                                />
                                {lockSearch && (
                                  <button
                                    type="button"
                                    onClick={() => setLockSearch("")}
                                    className="cursor-pointer"
                                    style={{ color: "var(--text-muted)" }}
                                  >
                                    <X className="w-3 h-3" />
                                  </button>
                                )}
                              </div>
                            )}
                            <button
                              type="button"
                              onClick={() => runFileLockCheck(filePath)}
                              disabled={lockLoading}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer hover:bg-[var(--bg-surface-hover)]"
                              style={{
                                borderColor: "var(--border-subtle)",
                                color: "var(--text-secondary)",
                              }}
                            >
                              <RefreshCw
                                className={`w-3 h-3 ${
                                  lockLoading ? "animate-spin" : ""
                                }`}
                              />
                              {t("tools.filelock.rescan")}
                            </button>
                          </div>
                        </div>

                        <div
                          className="rounded-xl border overflow-hidden"
                          style={{ borderColor: "var(--border-subtle)" }}
                        >
                          <div
                            className="grid grid-cols-[minmax(180px,1.5fr)_130px_84px_190px] items-center gap-3 px-3.5 py-2 border-b text-[11px] font-semibold uppercase tracking-wider"
                            style={{
                              borderColor: "var(--border-subtle)",
                              backgroundColor: "var(--bg-subtle)",
                              color: "var(--text-muted)",
                            }}
                          >
                            <SortHeaderButton
                              label={t("tools.filelock.col.app")}
                              active={lockSortField === "appName"}
                              asc={lockSortAsc}
                              onClick={() => toggleLockSort("appName")}
                            />
                            <SortHeaderButton
                              label={t("tools.filelock.col.type")}
                              active={lockSortField === "appType"}
                              asc={lockSortAsc}
                              onClick={() => toggleLockSort("appType")}
                            />
                            <SortHeaderButton
                              label="PID"
                              active={lockSortField === "pid"}
                              asc={lockSortAsc}
                              onClick={() => toggleLockSort("pid")}
                            />
                            <span className="text-right">
                              {t("tools.filelock.col.action")}
                            </span>
                          </div>

                          {displayedLockResults.map((lock) => (
                            <div
                              key={`${lock.pid}-${lock.appName}`}
                              className="grid grid-cols-[minmax(180px,1.5fr)_130px_84px_190px] items-center gap-3 px-3.5 py-2.5 border-b last:border-b-0 text-xs hover:bg-[var(--bg-surface-hover)] transition-colors"
                              style={{ borderColor: "var(--border-subtle)" }}
                            >
                              <div className="min-w-0">
                                <div
                                  className="font-semibold truncate"
                                  title={lock.appName}
                                >
                                  {lock.appName}
                                </div>
                                <div
                                  className="text-[11px] font-mono truncate flex items-center gap-1.5"
                                  style={{ color: "var(--text-muted)" }}
                                >
                                  <span className="truncate">
                                    {lock.processName}
                                  </span>
                                  {lock.serviceShortName && (
                                    <span
                                      className="text-[10px] px-1.5 py-0.2 rounded shrink-0"
                                      style={{
                                        backgroundColor:
                                          "var(--accent-cpu-soft)",
                                        color: "var(--accent-cpu)",
                                      }}
                                    >
                                      {t("tools.filelock.servicePrefix")}{" "}
                                      {lock.serviceShortName}
                                    </span>
                                  )}
                                </div>
                              </div>
                              <div className="truncate">
                                <span
                                  className="text-[10px] font-semibold px-2 py-0.5 rounded-full whitespace-nowrap"
                                  style={{
                                    backgroundColor: "var(--bg-subtle)",
                                    color: "var(--text-secondary)",
                                  }}
                                >
                                  {localizeFileLockAppType(
                                    lock.appType,
                                    language
                                  )}
                                </span>
                              </div>
                              <div>
                                <button
                                  type="button"
                                  onClick={() => onInspectPid(lock.pid)}
                                  className="px-1.5 py-0.5 rounded-md text-[10px] font-mono font-semibold tabular-nums cursor-pointer hover:underline"
                                  style={{
                                    backgroundColor: "var(--accent-net-soft)",
                                    color: "var(--accent-net)",
                                  }}
                                >
                                  {lock.pid}
                                </button>
                              </div>
                              <div className="flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => onInspectPid(lock.pid)}
                                  className="px-2.5 py-1 rounded-lg text-[11px] font-medium border cursor-pointer hover:bg-[var(--bg-surface-hover)]"
                                  style={{
                                    borderColor: "var(--border-subtle)",
                                  }}
                                >
                                  {t("tools.filelock.details")}
                                </button>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    try {
                                      const res = await api.killProcess(
                                        lock.pid
                                      );
                                      onActionFeedback(res);
                                      scheduleTimer(
                                        () => runFileLockCheck(filePath),
                                        400
                                      );
                                    } catch (err) {
                                      onActionFeedback({
                                        ok: false,
                                        message: String(err),
                                      });
                                    }
                                  }}
                                  className="px-2.5 py-1 rounded-lg text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                                  style={{
                                    backgroundColor:
                                      "var(--accent-danger-soft)",
                                    color: "var(--accent-danger)",
                                  }}
                                >
                                  <Trash2 className="w-3 h-3" />
                                  {t("tools.filelock.unlockKill")}
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                  </motion.div>
                )}
              </div>
            </div>
          )}

          {/* TAB 4: PERSISTENT PROCESS RULES */}
          {subTab === "rules" && (
            <div className="grid grid-cols-1 lg:grid-cols-[340px_1fr] gap-4 flex-1 min-h-0">
              {/* Compact Create / Edit Form */}
              <form
                onSubmit={handleSaveRule}
                className="fluent-card p-4 flex flex-col gap-3 h-fit"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold flex items-center gap-2">
                    <Plus
                      className="w-4 h-4"
                      style={{ color: "var(--accent-ram)" }}
                    />
                    {editingRuleId
                      ? t("tools.rules.editTitle")
                      : t("tools.rules.newTitle")}
                  </h3>
                  {editingRuleId && (
                    <button
                      type="button"
                      onClick={resetRuleForm}
                      className="text-[11px] hover:underline cursor-pointer"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("tools.rules.cancel")}
                    </button>
                  )}
                </div>

                <div className="flex flex-col gap-1">
                  <label
                    className="text-[11px] font-medium"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("tools.rules.procLabel")}
                  </label>
                  <input
                    value={ruleProcName}
                    onChange={(e) => setRuleProcName(e.target.value)}
                    placeholder={t("tools.rules.procPlaceholder")}
                    required
                    className="px-3 py-2 rounded-xl border text-xs font-mono outline-none"
                    style={{
                      backgroundColor: "var(--bg-subtle)",
                      borderColor: "var(--border-subtle)",
                      color: "var(--text-primary)",
                    }}
                  />
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="flex flex-col gap-1">
                    <label
                      className="text-[11px] font-medium"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("tools.rules.priority")}
                    </label>
                    <select
                      value={rulePriority}
                      onChange={(e) => setRulePriority(e.target.value)}
                      className="px-2.5 py-2 rounded-xl border text-xs outline-none cursor-pointer"
                      style={{
                        backgroundColor: "var(--bg-surface-solid)",
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <option value="">{t("tools.rules.unchanged")}</option>
                      <option value="idle">{t("tools.rules.prio.idle")}</option>
                      <option value="below_normal">
                        {t("tools.rules.prio.belowNormal")}
                      </option>
                      <option value="normal">
                        {t("tools.rules.prio.normal")}
                      </option>
                      <option value="above_normal">
                        {t("tools.rules.prio.aboveNormal")}
                      </option>
                      <option value="high">{t("tools.rules.prio.high")}</option>
                    </select>
                  </div>

                  <div className="flex flex-col gap-1">
                    <label
                      className="text-[11px] font-medium"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("tools.rules.ecoMode")}
                    </label>
                    <select
                      value={ruleEcoMode}
                      onChange={(e) => setRuleEcoMode(e.target.value)}
                      className="px-2.5 py-2 rounded-xl border text-xs outline-none cursor-pointer"
                      style={{
                        backgroundColor: "var(--bg-surface-solid)",
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <option value="">{t("tools.rules.unchanged")}</option>
                      <option value="on">{t("tools.rules.enable")}</option>
                      <option value="off">{t("tools.rules.disable")}</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="flex flex-col gap-1">
                    <label
                      className="text-[11px] font-medium"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("tools.rules.cpuAlert")}
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={ruleAlertCpu}
                      onChange={(e) => setRuleAlertCpu(e.target.value)}
                      placeholder={t("tools.rules.cpuPlaceholder")}
                      className="px-3 py-2 rounded-xl border text-xs tabular-nums outline-none"
                      style={{
                        backgroundColor: "var(--bg-subtle)",
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label
                      className="text-[11px] font-medium"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("tools.rules.ramAlert")}
                    </label>
                    <input
                      type="number"
                      min={16}
                      value={ruleAlertRam}
                      onChange={(e) => setRuleAlertRam(e.target.value)}
                      placeholder={t("tools.rules.ramPlaceholder")}
                      className="px-3 py-2 rounded-xl border text-xs tabular-nums outline-none"
                      style={{
                        backgroundColor: "var(--bg-subtle)",
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    />
                  </div>
                </div>

                {ruleProcName.trim() !== "" && !hasRuleConfig && (
                  <div
                    className="text-[11px]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("tools.rules.validationHint")}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={!ruleProcName.trim() || !hasRuleConfig}
                  className="mt-1 py-2 rounded-xl text-xs font-semibold text-white cursor-pointer disabled:opacity-40"
                  style={{ backgroundColor: "var(--accent-ram)" }}
                >
                  {editingRuleId
                    ? t("tools.rules.saveChanges")
                    : t("tools.rules.saveRule")}
                </button>
              </form>

              {/* Saved Rules Panel */}
              <div className="flex flex-col gap-2.5 min-h-0 overflow-hidden">
                {/* Search + Status Filter Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
                  <div
                    className="flex items-center gap-2 px-3 py-1.5 rounded-xl border flex-1 min-w-[180px] max-w-sm"
                    style={{
                      backgroundColor: "var(--bg-surface)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <Search
                      className="w-3.5 h-3.5 shrink-0"
                      style={{ color: "var(--text-muted)" }}
                    />
                    <input
                      value={ruleSearch}
                      onChange={(e) => {
                        clearRulesPin();
                        setRuleSearch(e.target.value);
                      }}
                      placeholder={t("tools.rules.searchPlaceholder")}
                      className="bg-transparent outline-none text-xs flex-1"
                      style={{ color: "var(--text-primary)" }}
                    />
                    {ruleSearch && (
                      <button
                        type="button"
                        onClick={() => {
                          clearRulesPin();
                          setRuleSearch("");
                        }}
                        className="p-0.5 rounded hover:bg-[var(--bg-surface-hover)] cursor-pointer"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {(
                      [
                        {
                          id: "all",
                          label: t("tools.rules.filter.all", {
                            count: rules.length,
                          }),
                        },
                        {
                          id: "active",
                          label: t("tools.rules.filter.active", {
                            count: rulesMeta.activeCount,
                          }),
                        },
                        {
                          id: "disabled",
                          label: t("tools.rules.filter.disabled", {
                            count: rulesMeta.disabledCount,
                          }),
                        },
                      ] as const
                    ).map((f) => {
                      const active = ruleStatusFilter === f.id;
                      return (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => {
                            clearRulesPin();
                            setRuleStatusFilter(f.id);
                          }}
                          className="px-2.5 py-1 rounded-full text-xs font-medium border cursor-pointer tabular-nums transition-colors"
                          style={{
                            backgroundColor: active
                              ? "var(--accent-ram-soft)"
                              : "var(--bg-surface)",
                            borderColor: active
                              ? "var(--accent-ram)"
                              : "var(--border-subtle)",
                            color: active
                              ? "var(--accent-ram)"
                              : "var(--text-secondary)",
                          }}
                        >
                          {f.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Rules Table Card */}
                <div className="fluent-card flex-1 flex flex-col overflow-hidden min-h-0">
                  <div
                    className="grid grid-cols-[minmax(140px,1fr)_minmax(180px,1.5fr)_70px_118px] items-center gap-3 px-4 py-2.5 border-b text-[11px] font-semibold uppercase tracking-wider shrink-0"
                    style={{
                      borderColor: "var(--border-subtle)",
                      backgroundColor: "var(--bg-subtle)",
                      color: "var(--text-muted)",
                    }}
                  >
                    <SortHeaderButton
                      label={t("tools.rules.col.process")}
                      active={ruleSortField === "processName"}
                      asc={ruleSortAsc}
                      onClick={() => toggleRuleSort("processName")}
                    />
                    <SortHeaderButton
                      label={t("tools.rules.col.config")}
                      active={ruleSortField === "priority"}
                      asc={ruleSortAsc}
                      onClick={() => toggleRuleSort("priority")}
                    />
                    <SortHeaderButton
                      label={t("tools.rules.col.status")}
                      active={ruleSortField === "status"}
                      asc={ruleSortAsc}
                      onClick={() => toggleRuleSort("status")}
                    />
                    <span className="text-right">
                      {t("tools.rules.col.actions")}
                    </span>
                  </div>

                  <div className="flex-1 overflow-y-auto">
                    {rulesLoading && !rulesLoadedOnce ? (
                      <div
                        className="p-8 text-center text-xs"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {t("tools.rules.loading")}
                      </div>
                    ) : displayedRules.length === 0 ? (
                      <div
                        className="p-8 text-center text-xs flex flex-col items-center gap-2"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <span>
                          {rules.length === 0
                            ? t("tools.rules.empty")
                            : t("tools.rules.emptyFiltered")}
                        </span>
                        {(ruleSearch.trim() !== "" ||
                          ruleStatusFilter !== "all") && (
                          <button
                            type="button"
                            onClick={() => {
                              clearRulesPin();
                              setRuleSearch("");
                              setRuleStatusFilter("all");
                            }}
                            className="px-3 py-1 rounded-lg border text-xs font-medium cursor-pointer hover:bg-[var(--bg-surface-hover)]"
                            style={{
                              borderColor: "var(--border-subtle)",
                              color: "var(--text-primary)",
                            }}
                          >
                            {t("tools.resetFilters")}
                          </button>
                        )}
                      </div>
                    ) : (
                      displayedRules.map((rule) => {
                        const isEditing = editingRuleId === rule.id;
                        return (
                          <div
                            key={rule.id}
                            className="grid grid-cols-[minmax(140px,1fr)_minmax(180px,1.5fr)_70px_118px] items-center gap-3 px-4 py-2.5 border-b text-xs hover:bg-[var(--bg-surface-hover)] transition-colors"
                            style={{
                              borderColor: "var(--border-subtle)",
                              backgroundColor: isEditing
                                ? "var(--accent-ram-soft)"
                                : undefined,
                              opacity: rule.enabled ? 1 : 0.6,
                            }}
                          >
                            <div
                              className="font-semibold font-mono truncate"
                              title={rule.processName}
                            >
                              {rule.processName}
                            </div>

                            <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                              {rule.priority && (
                                <span
                                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded whitespace-nowrap"
                                  style={{
                                    backgroundColor: "var(--accent-cpu-soft)",
                                    color: "var(--accent-cpu)",
                                  }}
                                >
                                  {t("tools.rules.priority")}:{" "}
                                  {rule.priority === "idle"
                                    ? t("tools.rules.prio.idle")
                                    : rule.priority === "below_normal"
                                      ? t("tools.rules.prio.belowNormal")
                                      : rule.priority === "normal"
                                        ? t("tools.rules.prio.normal")
                                        : rule.priority === "above_normal"
                                          ? t("tools.rules.prio.aboveNormal")
                                          : rule.priority === "high"
                                            ? t("tools.rules.prio.high")
                                            : rule.priority}
                                </span>
                              )}
                              {rule.ecoMode != null && (
                                <span
                                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded whitespace-nowrap"
                                  style={{
                                    backgroundColor: "var(--accent-gpu-soft)",
                                    color: "var(--accent-gpu)",
                                  }}
                                >
                                  Eco:{" "}
                                  {rule.ecoMode
                                    ? t("tools.rules.ecoOn")
                                    : t("tools.rules.ecoOff")}
                                </span>
                              )}
                              {rule.affinityMask && (
                                <span
                                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded font-mono whitespace-nowrap"
                                  style={{
                                    backgroundColor: "var(--accent-net-soft)",
                                    color: "var(--accent-net)",
                                  }}
                                >
                                  {t("tools.rules.affinityBadge", {
                                    mask: rule.affinityMask,
                                  })}
                                </span>
                              )}
                              {rule.alertCpuPct != null && (
                                <span
                                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded tabular-nums whitespace-nowrap"
                                  style={{
                                    backgroundColor: "var(--accent-disk-soft)",
                                    color: "var(--accent-disk)",
                                  }}
                                >
                                  CPU &gt; {rule.alertCpuPct}%
                                </span>
                              )}
                              {rule.alertRamMb != null && (
                                <span
                                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded tabular-nums whitespace-nowrap"
                                  style={{
                                    backgroundColor: "var(--accent-ram-soft)",
                                    color: "var(--accent-ram)",
                                  }}
                                >
                                  RAM &gt; {rule.alertRamMb} MB
                                </span>
                              )}
                            </div>

                            <div>
                              <button
                                type="button"
                                onClick={() => handleToggleRule(rule)}
                                className="w-9 h-5 rounded-full p-0.5 transition-colors duration-200 cursor-pointer flex items-center"
                                style={{
                                  backgroundColor: rule.enabled
                                    ? "var(--accent-gpu)"
                                    : "var(--border-strong)",
                                }}
                                title={
                                  rule.enabled
                                    ? t("tools.rules.disable")
                                    : t("tools.rules.enable")
                                }
                              >
                                <span
                                  className="w-4 h-4 rounded-full bg-white shadow-sm block transition-transform duration-200 ease-out"
                                  style={{
                                    transform: rule.enabled
                                      ? "translateX(16px)"
                                      : "translateX(0px)",
                                  }}
                                />
                              </button>
                            </div>

                            <div className="flex items-center justify-end gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleEditRule(rule)}
                                className="px-2 py-1 rounded-lg text-[11px] font-medium border cursor-pointer hover:bg-[var(--bg-surface-hover)]"
                                style={{ borderColor: "var(--border-subtle)" }}
                              >
                                {t("tools.rules.edit")}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteRule(rule)}
                                className="p-1.5 rounded-lg hover:bg-red-500/15 text-red-500 cursor-pointer"
                                title={t("tools.rules.delete")}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </motion.div>
      </div>
    );
  }
);

SystemToolsView.displayName = "SystemToolsView";
