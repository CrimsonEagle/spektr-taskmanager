import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowsDownUp as ArrowUpDown,
  CaretLeft,
  CaretRight,
  ClockCounterClockwise as History,
  Cpu,
  DownloadSimple as Download,
  Fan,
  Gauge,
  GraphicsCard as Gpu,
  HardDrives as HardDrive,
  Info,
  Lightning as Zap,
  Lock,
  Memory as MemoryStick,
  Shield,
  Thermometer,
  Warning as AlertTriangle,
  WifiHigh as Wifi,
  X,
} from "@phosphor-icons/react";
import { InteractiveAreaChart } from "../components/charts/InteractiveAreaChart";
import { Sparkline } from "../components/charts/Sparkline";
import { localizeSpikeReason, TranslationKey, useI18n } from "../i18n";
import {
  escapeCsvCell,
  escapeMdCell,
  formatBytes,
  formatRamAxisGb,
  formatSignedBytes,
  formatSpeed,
  formatTimeShort,
  getCategoryMeta,
} from "../lib/format";
import { api } from "../lib/tauri";
import {
  ActionResult,
  BlameProcess,
  HistoryPoint,
  PerformanceMetric,
  ProcessCategory,
  RamProcessChange,
  RamRangeDiff,
  TelemetrySnapshot,
  TimeRange,
} from "../types/telemetry";

interface PerformanceViewProps {
  snapshot: TelemetrySnapshot;
  history: HistoryPoint[];
  activeMetric?: PerformanceMetric;
  onMetricChange?: (metric: PerformanceMetric) => void;
  initialSpikeTimestamp?: number | null;
  onClearInitialSpike?: () => void;
  chartFreezeOnHover?: boolean;
  onInspectPid: (pid: number, fallback?: BlameProcess) => void;
  onRestartAsAdmin?: () => void;
  onActionFeedback?: (res: ActionResult) => void;
}

type MetricKey = "cpu" | "ram" | "gpu" | "disk" | "net";
type TimeWindow = 60 | 300 | 900;
type GpuSeriesKey = "overall" | "3d" | "copy" | "encode" | "decode";
type RamDiffFilter = "all" | "started" | "exited" | "changed" | "transient";

const GPU_SERIES_META: Record<
  GpuSeriesKey,
  {
    label: string;
    shortLabel: string;
    chartTitle: string;
    selector: (p: HistoryPoint) => number;
  }
> = {
  overall: {
    label: "GPU Gesamt",
    shortLabel: "GPU",
    chartTitle: "GPU",
    selector: (p) => p.gpuPercent,
  },
  "3d": {
    label: "3D",
    shortLabel: "3D",
    chartTitle: "GPU · 3D",
    selector: (p) => p.gpuEngine3d ?? 0,
  },
  copy: {
    label: "Copy",
    shortLabel: "Copy",
    chartTitle: "GPU · Copy",
    selector: (p) => p.gpuEngineCopy ?? 0,
  },
  encode: {
    label: "Video Encode",
    shortLabel: "Encode",
    chartTitle: "GPU · Video Encode",
    selector: (p) => p.gpuEngineEncode ?? 0,
  },
  decode: {
    label: "Video Decode",
    shortLabel: "Decode",
    chartTitle: "GPU · Video Decode",
    selector: (p) => p.gpuEngineDecode ?? 0,
  },
};

function perfToMetricKey(m: PerformanceMetric): MetricKey {
  if (m === "memory") return "ram";
  if (m === "network") return "net";
  return m;
}

function metricKeyToPerf(k: MetricKey): PerformanceMetric {
  if (k === "ram") return "memory";
  if (k === "net") return "network";
  return k;
}

// Stable valueSelector functions outside the component so InteractiveAreaChart's useMemo
// is NOT invalidated on every mousemove/hover re-render!
const METRIC_SELECTORS: Record<MetricKey, (p: HistoryPoint) => number> = {
  cpu: (p) => p.cpuPercent,
  ram: (p) => p.ramPercent,
  gpu: (p) => p.gpuPercent,
  disk: (p) => p.diskMbPerSec,
  net: (p) => p.netKbPerSec,
};
const DISK_ACTIVE_SELECTOR = (p: HistoryPoint) => p.diskActivePercent ?? 0;

const METRIC_STATIC_META: Record<
  MetricKey,
  {
    labelKey?: TranslationKey;
    labelFallback: string;
    color: string;
    unit: string;
    max: number | undefined;
    listTitleSingleKey: TranslationKey;
    listTitleRangeKey: TranslationKey;
    emptyTextKey: TranslationKey;
  }
> = {
  cpu: {
    labelFallback: "CPU",
    color: "var(--accent-cpu)",
    unit: "%",
    max: 100,
    listTitleSingleKey: "perf.list.cpu",
    listTitleRangeKey: "perf.list.cpuRange",
    emptyTextKey: "perf.list.cpuEmpty",
  },
  ram: {
    labelFallback: "RAM",
    color: "var(--accent-ram)",
    unit: "%",
    max: 100,
    listTitleSingleKey: "perf.list.ram",
    listTitleRangeKey: "perf.list.ramRange",
    emptyTextKey: "perf.list.ramEmpty",
  },
  gpu: {
    labelFallback: "GPU",
    color: "var(--accent-gpu)",
    unit: "%",
    max: 100,
    listTitleSingleKey: "perf.list.gpu",
    listTitleRangeKey: "perf.list.gpuRange",
    emptyTextKey: "perf.list.gpuEmpty",
  },
  disk: {
    labelKey: "perf.metric.diskIo",
    labelFallback: "Disk I/O",
    color: "var(--accent-disk)",
    unit: "MB/s",
    max: undefined,
    listTitleSingleKey: "perf.list.disk",
    listTitleRangeKey: "perf.list.diskRange",
    emptyTextKey: "perf.list.diskEmpty",
  },
  net: {
    labelKey: "perf.metric.net",
    labelFallback: "Netzwerk",
    color: "var(--accent-net)",
    unit: "KB/s",
    max: undefined,
    listTitleSingleKey: "perf.list.net",
    listTitleRangeKey: "perf.list.netRange",
    emptyTextKey: "perf.list.netEmpty",
  },
};

interface AggregatedProcess {
  key: string;
  pid: number;
  name: string;
  subtitle: string;
  category: ProcessCategory;
  avgCpu: number;
  maxCpu: number;
  avgGpu: number;
  maxGpu: number;
  avgRamBytes: number;
  maxRamBytes: number;
  avgDiskBytes: number;
  maxDiskBytes: number;
  avgNetBytes: number;
  maxNetBytes: number;
  avgNetRxBytes: number;
  avgNetTxBytes: number;
  avgNetConns: number;
  maxNetConns: number;
  maxNetPorts: number;
  samples: number;
}

export const PerformanceView: React.FC<PerformanceViewProps> = React.memo(({
  snapshot,
  history,
  activeMetric,
  onMetricChange,
  initialSpikeTimestamp,
  onClearInitialSpike,
  chartFreezeOnHover = true,
  onInspectPid,
  onRestartAsAdmin,
  onActionFeedback,
}) => {
  const { t, language } = useI18n();
  const [internalMetric, setInternalMetric] = useState<MetricKey>("cpu");
  const metric: MetricKey = activeMetric
    ? perfToMetricKey(activeMetric)
    : internalMetric;

  const selectMetric = (next: MetricKey) => {
    setInternalMetric(next);
    onMetricChange?.(metricKeyToPerf(next));
  };

  const [windowSec, setWindowSec] = useState<TimeWindow>(300);
  const [diskChartMode, setDiskChartMode] = useState<"active" | "throughput">(
    "active"
  );
  const [activeGpuSeries, setActiveGpuSeries] =
    useState<GpuSeriesKey>("overall");
  const [gpuBottomSlots, setGpuBottomSlots] = useState<GpuSeriesKey[]>([
    "3d",
    "copy",
    "encode",
    "decode",
  ]);
  const [selectedRange, setSelectedRange] = useState<TimeRange | null>(null);
  const [hoverPoint, setHoverPoint] = useState<HistoryPoint | null>(null);
  const [isChartInteracting, setIsChartInteracting] = useState(false);
  const [frozenHistory, setFrozenHistory] = useState<HistoryPoint[] | null>(null);
  const [ramRangeDiff, setRamRangeDiff] = useState<RamRangeDiff | null>(null);
  const [ramDiffFilter, setRamDiffFilter] = useState<RamDiffFilter>("all");
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [showAllProcesses, setShowAllProcesses] = useState(false);
  const [defaultProcessLimit, setDefaultProcessLimit] = useState(5);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const spikesScrollRef = useRef<HTMLDivElement>(null);
  const processListBoxRef = useRef<HTMLDivElement>(null);
  const [spikesCanScrollLeft, setSpikesCanScrollLeft] = useState(false);
  const [spikesCanScrollRight, setSpikesCanScrollRight] = useState(false);

  const handleSwapGpuSeries = (slotIndex: number) => {
    const clicked = gpuBottomSlots[slotIndex];
    if (!clicked) return;
    const prevActive = activeGpuSeries;
    setActiveGpuSeries(clicked);
    setGpuBottomSlots((prev) =>
      prev.map((key, idx) => (idx === slotIndex ? prevActive : key))
    );
  };

  const handleResetGpuSeries = () => {
    setActiveGpuSeries("overall");
    setGpuBottomSlots(["3d", "copy", "encode", "decode"]);
  };

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (
        exportMenuRef.current &&
        !exportMenuRef.current.contains(e.target as Node)
      ) {
        setExportMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExportMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [exportMenuOpen]);

  const slicedHistory = useMemo(() => {
    if (history.length === 0) return [];
    const latestTs = history[history.length - 1].timestampMs;
    const cutoffTs = latestTs - windowSec * 1000;
    let startIdx = 0;
    while (startIdx < history.length && history[startIdx].timestampMs < cutoffTs) {
      startIdx++;
    }
    return history.slice(startIdx);
  }, [history, windowSec]);

  const slicedHistoryRef = useRef<HistoryPoint[]>(slicedHistory);
  slicedHistoryRef.current = slicedHistory;

  const handleChartInteractionChange = useCallback(
    (active: boolean) => {
      setIsChartInteracting(active);
      if (active && chartFreezeOnHover) {
        setFrozenHistory((prev) => prev ?? slicedHistoryRef.current);
      } else {
        setFrozenHistory(null);
      }
    },
    [chartFreezeOnHover]
  );

  useEffect(() => {
    if (!chartFreezeOnHover) {
      setFrozenHistory(null);
    }
  }, [chartFreezeOnHover]);

  useEffect(() => {
    setFrozenHistory(null);
  }, [windowSec]);

  const isChartFrozen =
    chartFreezeOnHover && isChartInteracting && frozenHistory !== null;
  const chartHistory = isChartFrozen ? frozenHistory : slicedHistory;

  // Jump from Overview spike alert -> select a smart ±2.5s window around that spike
  useEffect(() => {
    if (!initialSpikeTimestamp || slicedHistory.length === 0) return;
    const minTs = slicedHistory[0].timestampMs;
    const maxTs = slicedHistory[slicedHistory.length - 1].timestampMs;
    setSelectedRange({
      startMs: Math.max(minTs, initialSpikeTimestamp - 2500),
      endMs: Math.min(maxTs, initialSpikeTimestamp + 2500),
    });
    onClearInitialSpike?.();
  }, [initialSpikeTimestamp, slicedHistory, onClearInitialSpike]);

  const staticMeta = METRIC_STATIC_META[metric];
  const isDiskActiveChart = metric === "disk" && diskChartMode === "active";
  const activeGpuMeta = GPU_SERIES_META[activeGpuSeries];
  const valueSelector = isDiskActiveChart
    ? DISK_ACTIVE_SELECTOR
    : metric === "gpu"
      ? activeGpuMeta.selector
      : METRIC_SELECTORS[metric];

  const getLiveGpuSeriesVal = (key: GpuSeriesKey): number | null => {
    switch (key) {
      case "overall":
        return snapshot.gpu.usagePercent;
      case "3d":
        return snapshot.gpu.engine3dPercent ?? 0;
      case "copy":
        return snapshot.gpu.engineCopyPercent ?? 0;
      case "encode":
        return snapshot.gpu.engineVideoEncodePercent ?? 0;
      case "decode":
        return snapshot.gpu.engineVideoDecodePercent ?? 0;
    }
  };

  const activeGpuLiveVal = getLiveGpuSeriesVal(activeGpuSeries);

  const currentMetricText =
    metric === "cpu"
      ? `${snapshot.cpu.totalUsage.toFixed(1)}%`
      : metric === "ram"
        ? `${snapshot.memory.usagePercent.toFixed(1)}%`
        : metric === "gpu"
          ? activeGpuLiveVal != null
            ? `${activeGpuLiveVal.toFixed(0)}%`
            : "–"
          : metric === "disk"
            ? isDiskActiveChart
              ? `${(snapshot.disk.activePercent ?? 0).toFixed(0)}%`
              : formatSpeed(
                  snapshot.disk.readBytesPerSec + snapshot.disk.writeBytesPerSec
                )
            : formatSpeed(
                snapshot.network.rxBytesPerSec + snapshot.network.txBytesPerSec
              );

  const metricIcon =
    metric === "cpu" ? (
      <Cpu className="w-4 h-4" />
    ) : metric === "ram" ? (
      <MemoryStick className="w-4 h-4" />
    ) : metric === "gpu" ? (
      <Gpu className="w-4 h-4" />
    ) : metric === "disk" ? (
      <HardDrive className="w-4 h-4" />
    ) : (
      <Wifi className="w-4 h-4" />
    );

  const metricConfig = {
    ...staticMeta,
    label:
      metric === "gpu"
        ? activeGpuMeta.chartTitle
        : staticMeta.labelKey
          ? t(staticMeta.labelKey)
          : staticMeta.labelFallback,
    listTitleSingle: t(staticMeta.listTitleSingleKey),
    listTitleRange: t(staticMeta.listTitleRangeKey),
    emptyText: t(staticMeta.emptyTextKey),
    unit: isDiskActiveChart ? "%" : staticMeta.unit,
    max: isDiskActiveChart ? 100 : staticMeta.max,
    selector: valueSelector,
    current: currentMetricText,
    icon: metricIcon,
  };
  const gpuSeriesLabel = (key: GpuSeriesKey) =>
    key === "overall" ? t("perf.gpuOverall") : GPU_SERIES_META[key].label;

  // 60-sample mini-history for GPU engine Sparklines (including overall for swap slots)
  const gpuEngineSeries = useMemo<Record<GpuSeriesKey, number[]>>(() => {
    const recent = history.slice(-60);
    return {
      overall: recent.map((h) => h.gpuPercent),
      "3d": recent.map((h) => h.gpuEngine3d ?? 0),
      copy: recent.map((h) => h.gpuEngineCopy ?? 0),
      encode: recent.map((h) => h.gpuEngineEncode ?? 0),
      decode: recent.map((h) => h.gpuEngineDecode ?? 0),
    };
  }, [history]);

  const activePoints = useMemo<HistoryPoint[]>(() => {
    if (selectedRange) {
      const inChart = chartHistory.filter(
        (pt) =>
          pt.timestampMs >= selectedRange.startMs &&
          pt.timestampMs <= selectedRange.endMs
      );
      if (inChart.length > 0) return inChart;
      const inFull = history.filter(
        (pt) =>
          pt.timestampMs >= selectedRange.startMs &&
          pt.timestampMs <= selectedRange.endMs
      );
      if (inFull.length > 0) return inFull;
    }
    if (hoverPoint) return [hoverPoint];
    return [snapshot.latestPoint];
  }, [selectedRange, chartHistory, history, hoverPoint, snapshot.latestPoint]);

  const isRangeMode = activePoints.length > 1;
  const isPinned = selectedRange !== null;
  const isRamRangeDiffMode = metric === "ram" && isRangeMode;

  const totalRamBytes = snapshot.memory.totalBytes;
  const getPointRamBytes = useCallback(
    (pt: HistoryPoint): number => {
      if (pt.ramUsedBytes && pt.ramUsedBytes > 0) return pt.ramUsedBytes;
      if (totalRamBytes > 0) return Math.round((pt.ramPercent / 100) * totalRamBytes);
      return 0;
    },
    [totalRamBytes]
  );

  const ramSecondaryYTickFormatter = useMemo(() => {
    if (metric !== "ram" || totalRamBytes <= 0) return undefined;
    return (pct: number) => formatRamAxisGb((pct / 100) * totalRamBytes);
  }, [metric, totalRamBytes]);

  const ramFormatPointValue = useMemo(() => {
    if (metric !== "ram") return undefined;
    return (pt: HistoryPoint, val: number) =>
      `${val.toFixed(1)}% · ${formatBytes(getPointRamBytes(pt))}`;
  }, [metric, getPointRamBytes]);

  const ramFormatRangeSub = useMemo(() => {
    if (metric !== "ram") return undefined;
    return (start: HistoryPoint, end: HistoryPoint, spanSec: number) => {
      const delta = getPointRamBytes(end) - getPointRamBytes(start);
      return `${spanSec}s · ${formatSignedBytes(delta)}`;
    };
  }, [metric, getPointRamBytes]);

  useEffect(() => {
    setRamDiffFilter("all");
    if (
      metric !== "ram" ||
      !selectedRange ||
      selectedRange.endMs <= selectedRange.startMs
    ) {
      setRamRangeDiff(null);
      return;
    }
    let cancelled = false;
    api
      .getRamRangeDiff(selectedRange.startMs, selectedRange.endMs)
      .then((diff) => {
        if (!cancelled) setRamRangeDiff(diff);
      })
      .catch((err) => {
        console.error("Failed to compute RAM range diff:", err);
        if (!cancelled) setRamRangeDiff(null);
      });
    return () => {
      cancelled = true;
    };
  }, [metric, selectedRange]);

  const filteredRamChanges = useMemo<RamProcessChange[]>(() => {
    if (!ramRangeDiff) return [];
    const list = ramRangeDiff.changes;
    switch (ramDiffFilter) {
      case "started":
        return list.filter((c) => c.status === "started");
      case "exited":
        return list.filter((c) => c.status === "exited");
      case "changed":
        return list.filter(
          (c) =>
            c.status === "grew" ||
            c.status === "shrank" ||
            c.status === "unchanged"
        );
      case "transient":
        return list.filter((c) => c.status === "transient");
      default:
        return list;
    }
  }, [ramRangeDiff, ramDiffFilter]);

  const maxRamImpactInList = useMemo(() => {
    let maxVal = 1024 * 1024;
    for (const c of filteredRamChanges) {
      const imp =
        c.status === "transient" || c.status === "unchanged"
          ? c.peakBytes
          : Math.abs(c.deltaBytes);
      if (imp > maxVal) maxVal = imp;
    }
    return maxVal;
  }, [filteredRamChanges]);

  const computeAnalytics = useCallback(
    (points: HistoryPoint[]) => {
      const safePoints = points.length > 0 ? points : [snapshot.latestPoint];
      const n = safePoints.length;
      let sumCpu = 0;
      let maxCpu = 0;
      let sumRam = 0;
      let maxRam = 0;
      let sumGpu = 0;
      let maxGpu = 0;
      let sumGpuSelected = 0;
      let maxGpuSelected = 0;
      let sumGpu3d = 0;
      let sumGpuCopy = 0;
      let sumGpuEncode = 0;
      let sumGpuDecode = 0;
      let sumDisk = 0;
      let maxDisk = 0;
      let sumDiskActive = 0;
      let maxDiskActive = 0;
      let sumDiskResp = 0;
      let sumDiskRead = 0;
      let sumDiskWrite = 0;
      let sumNet = 0;
      let maxNet = 0;
      let sumNetRx = 0;
      let sumNetTx = 0;
      let sumUnacc = 0;
      let maxUnacc = 0;

      const gpuSelectedSelector = GPU_SERIES_META[activeGpuSeries].selector;

      for (let i = 0; i < n; i++) {
        const p = safePoints[i];
        sumCpu += p.cpuPercent;
        if (p.cpuPercent > maxCpu) maxCpu = p.cpuPercent;
        sumRam += p.ramPercent;
        if (p.ramPercent > maxRam) maxRam = p.ramPercent;
        sumGpu += p.gpuPercent;
        if (p.gpuPercent > maxGpu) maxGpu = p.gpuPercent;
        const gSel = gpuSelectedSelector(p);
        sumGpuSelected += gSel;
        if (gSel > maxGpuSelected) maxGpuSelected = gSel;
        sumGpu3d += p.gpuEngine3d ?? 0;
        sumGpuCopy += p.gpuEngineCopy ?? 0;
        sumGpuEncode += p.gpuEngineEncode ?? 0;
        sumGpuDecode += p.gpuEngineDecode ?? 0;
        sumDisk += p.diskMbPerSec;
        if (p.diskMbPerSec > maxDisk) maxDisk = p.diskMbPerSec;
        const dAct = p.diskActivePercent ?? 0;
        sumDiskActive += dAct;
        if (dAct > maxDiskActive) maxDiskActive = dAct;
        sumDiskResp += p.diskAvgResponseMs ?? 0;
        sumDiskRead += p.diskReadBytesPerSec ?? 0;
        sumDiskWrite += p.diskWriteBytesPerSec ?? 0;
        sumNet += p.netKbPerSec;
        if (p.netKbPerSec > maxNet) maxNet = p.netKbPerSec;
        sumNetRx += p.netRxBytesPerSec ?? 0;
        sumNetTx += p.netTxBytesPerSec ?? 0;
        const unacc = p.unaccountedCpuPercent ?? 0;
        sumUnacc += unacc;
        if (unacc > maxUnacc) maxUnacc = unacc;
      }

      const pickSource = (pt: HistoryPoint): BlameProcess[] => {
        switch (metric) {
          case "ram":
            return pt.topRam ?? [];
          case "gpu":
            return pt.topGpu ?? [];
          case "disk":
            return pt.topDisk ?? [];
          case "net":
            return pt.topNet ?? [];
          default:
            return pt.topCpu ?? [];
        }
      };

      const procMap = new Map<
        string,
        {
          pid: number;
          name: string;
          subtitle: string;
          category: ProcessCategory;
          cpuSum: number;
          cpuMax: number;
          gpuSum: number;
          gpuMax: number;
          ramSum: number;
          ramMax: number;
          diskSum: number;
          diskMax: number;
          netSum: number;
          netMax: number;
          netRxSum: number;
          netTxSum: number;
          netConnSum: number;
          netConnMax: number;
          netPortsMax: number;
          seenCount: number;
        }
      >();

      for (const pt of safePoints) {
        for (const bp of pickSource(pt)) {
          const key = `${bp.pid}::${bp.name}`;
          const existing = procMap.get(key);
          const gpu = bp.gpuPercent ?? 0;
          const disk = bp.diskBytesPerSec ?? 0;
          const netRx = bp.netRxBytesPerSec ?? 0;
          const netTx = bp.netTxBytesPerSec ?? 0;
          const netTot = netRx + netTx;
          const netC = bp.netConnections ?? 0;
          const netP = bp.netListeningPorts ?? 0;

          if (existing) {
            existing.cpuSum += bp.cpuPercent;
            existing.cpuMax = Math.max(existing.cpuMax, bp.cpuPercent);
            existing.gpuSum += gpu;
            existing.gpuMax = Math.max(existing.gpuMax, gpu);
            existing.ramSum += bp.memoryBytes;
            existing.ramMax = Math.max(existing.ramMax, bp.memoryBytes);
            existing.diskSum += disk;
            existing.diskMax = Math.max(existing.diskMax, disk);
            existing.netSum += netTot;
            existing.netMax = Math.max(existing.netMax, netTot);
            existing.netRxSum += netRx;
            existing.netTxSum += netTx;
            existing.netConnSum += netC;
            existing.netConnMax = Math.max(existing.netConnMax, netC);
            existing.netPortsMax = Math.max(existing.netPortsMax, netP);
            existing.seenCount += 1;
            if (!existing.subtitle && bp.subtitle) existing.subtitle = bp.subtitle;
          } else {
            procMap.set(key, {
              pid: bp.pid,
              name: bp.name,
              subtitle: bp.subtitle,
              category: bp.category,
              cpuSum: bp.cpuPercent,
              cpuMax: bp.cpuPercent,
              gpuSum: gpu,
              gpuMax: gpu,
              ramSum: bp.memoryBytes,
              ramMax: bp.memoryBytes,
              diskSum: disk,
              diskMax: disk,
              netSum: netTot,
              netMax: netTot,
              netRxSum: netRx,
              netTxSum: netTx,
              netConnSum: netC,
              netConnMax: netC,
              netPortsMax: netP,
              seenCount: 1,
            });
          }
        }
      }

      const aggregated: AggregatedProcess[] = Array.from(procMap.entries()).map(
        ([key, v]) => ({
          key,
          pid: v.pid,
          name: v.name,
          subtitle: v.subtitle,
          category: v.category,
          avgCpu: v.cpuSum / n,
          maxCpu: v.cpuMax,
          avgGpu: v.gpuSum / n,
          maxGpu: v.gpuMax,
          avgRamBytes: v.ramSum / v.seenCount,
          maxRamBytes: v.ramMax,
          avgDiskBytes: v.diskSum / n,
          maxDiskBytes: v.diskMax,
          avgNetBytes: v.netSum / n,
          maxNetBytes: v.netMax,
          avgNetRxBytes: v.netRxSum / n,
          avgNetTxBytes: v.netTxSum / n,
          avgNetConns: v.netConnSum / n,
          maxNetConns: v.netConnMax,
          maxNetPorts: v.netPortsMax,
          samples: v.seenCount,
        })
      );

      switch (metric) {
        case "ram":
          aggregated.sort(
            (a, b) => b.avgRamBytes - a.avgRamBytes || b.maxRamBytes - a.maxRamBytes
          );
          break;
        case "gpu":
          aggregated.sort((a, b) => b.avgGpu - a.avgGpu || b.maxGpu - a.maxGpu);
          break;
        case "disk":
          aggregated.sort(
            (a, b) =>
              b.avgDiskBytes - a.avgDiskBytes || b.maxDiskBytes - a.maxDiskBytes
          );
          break;
        case "net":
          aggregated.sort(
            (a, b) =>
              b.avgNetBytes - a.avgNetBytes || b.maxNetBytes - a.maxNetBytes
          );
          break;
        default:
          aggregated.sort((a, b) => b.avgCpu - a.avgCpu || b.maxCpu - a.maxCpu);
          break;
      }

      const startMs = safePoints[0].timestampMs;
      const endMs = safePoints[n - 1].timestampMs;
      const durationSec = Math.max(1, Math.round((endMs - startMs) / 1000));

      return {
        count: n,
        durationSec,
        startMs,
        endMs,
        avgCpu: sumCpu / n,
        maxCpu,
        avgRam: sumRam / n,
        maxRam,
        avgGpu: sumGpu / n,
        maxGpu,
        avgGpuSelected: sumGpuSelected / n,
        maxGpuSelected,
        avgGpu3d: sumGpu3d / n,
        avgGpuCopy: sumGpuCopy / n,
        avgGpuEncode: sumGpuEncode / n,
        avgGpuDecode: sumGpuDecode / n,
        avgDisk: sumDisk / n,
        maxDisk,
        avgDiskActive: sumDiskActive / n,
        maxDiskActive,
        avgDiskResp: sumDiskResp / n,
        avgDiskReadBytes: sumDiskRead / n,
        avgDiskWriteBytes: sumDiskWrite / n,
        avgNet: sumNet / n,
        maxNet,
        avgNetRxBytes: sumNetRx / n,
        avgNetTxBytes: sumNetTx / n,
        avgUnaccounted: sumUnacc / n,
        maxUnaccounted: maxUnacc,
        topProcesses: aggregated.slice(0, 5),
        allProcesses: aggregated,
      };
    },
    [metric, activeGpuSeries, snapshot.latestPoint]
  );

  const analytics = useMemo(
    () => computeAnalytics(activePoints),
    [computeAnalytics, activePoints]
  );

  const isLiveMode = !isPinned && !hoverPoint;

  const activeRamUsedBytes = isLiveMode
    ? snapshot.memory.usedBytes
    : getPointRamBytes(activePoints[0]);

  const ramRangeStartBytes = ramRangeDiff
    ? ramRangeDiff.startUsedBytes
    : getPointRamBytes(activePoints[0]);
  const ramRangeEndBytes = ramRangeDiff
    ? ramRangeDiff.endUsedBytes
    : getPointRamBytes(activePoints[activePoints.length - 1]);
  const ramRangeDeltaBytes = ramRangeDiff
    ? ramRangeDiff.deltaUsedBytes
    : ramRangeEndBytes - ramRangeStartBytes;
  const ramRangePeakBytes = ramRangeDiff
    ? ramRangeDiff.peakUsedBytes
    : activePoints.reduce((acc, p) => Math.max(acc, getPointRamBytes(p)), 0);
  const ramRangeStartPct = ramRangeDiff
    ? ramRangeDiff.startPercent
    : activePoints[0].ramPercent;
  const ramRangeEndPct = ramRangeDiff
    ? ramRangeDiff.endPercent
    : activePoints[activePoints.length - 1].ramPercent;
  const ramRangeDeltaPct = ramRangeEndPct - ramRangeStartPct;
  const ramDeltaColor =
    ramRangeDeltaBytes > 0
      ? "var(--accent-danger)"
      : ramRangeDeltaBytes < 0
        ? "#10b981"
        : "var(--accent-ram)";

  const ramDiffChangedCount = useMemo(() => {
    if (!ramRangeDiff) return 0;
    return ramRangeDiff.changes.filter(
      (c) =>
        c.status === "grew" ||
        c.status === "shrank" ||
        c.status === "unchanged"
    ).length;
  }, [ramRangeDiff]);

  // Expandable process list: in Live mode up to 30 live processes from snapshot.processes;
  // in History/Range mode all unique aggregated BlameProcesses from the selected window.
  const { displayedProcesses, totalAvailableProcesses } = useMemo(() => {
    if (isLiveMode && snapshot.processes.length > 0) {
      const liveAgg: AggregatedProcess[] = snapshot.processes.map((p) => {
        const netRx = p.netRxBytesPerSec ?? 0;
        const netTx = p.netTxBytesPerSec ?? 0;
        const netTot = netRx + netTx;
        return {
          key: `${p.pid}::${p.name}`,
          pid: p.pid,
          name: p.name,
          subtitle: p.subtitle,
          category: p.category,
          avgCpu: p.cpuPercent,
          maxCpu: p.cpuPercent,
          avgGpu: p.gpuPercent,
          maxGpu: p.gpuPercent,
          avgRamBytes: p.memoryBytes,
          maxRamBytes: p.memoryBytes,
          avgDiskBytes: p.diskReadBytesPerSec + p.diskWriteBytesPerSec,
          maxDiskBytes: p.diskReadBytesPerSec + p.diskWriteBytesPerSec,
          avgNetBytes: netTot,
          maxNetBytes: netTot,
          avgNetRxBytes: netRx,
          avgNetTxBytes: netTx,
          avgNetConns: 0,
          maxNetConns: 0,
          maxNetPorts: 0,
          samples: 1,
        };
      });

      let filtered = liveAgg;
      if (metric === "ram") {
        filtered.sort((a, b) => b.avgRamBytes - a.avgRamBytes);
      } else if (metric === "gpu") {
        filtered.sort((a, b) => b.avgGpu - a.avgGpu);
      } else if (metric === "disk") {
        filtered.sort((a, b) => b.avgDiskBytes - a.avgDiskBytes);
      } else if (metric === "net") {
        filtered = liveAgg
          .filter((p) => p.avgNetBytes > 0)
          .sort((a, b) => b.avgNetBytes - a.avgNetBytes);
      } else {
        filtered.sort((a, b) => b.avgCpu - a.avgCpu);
      }

      const capped = filtered.slice(0, 30);
      return {
        displayedProcesses: showAllProcesses
          ? capped
          : capped.slice(0, defaultProcessLimit),
        totalAvailableProcesses: capped.length,
      };
    }

    const histAll = analytics.allProcesses;
    return {
      displayedProcesses: showAllProcesses
        ? histAll
        : histAll.slice(0, defaultProcessLimit),
      totalAvailableProcesses: histAll.length,
    };
  }, [
    isLiveMode,
    metric,
    snapshot.processes,
    analytics.allProcesses,
    showAllProcesses,
    defaultProcessLimit,
  ]);

  // Dynamically fit more process rows when the right panel grows taller on high-res displays
  useEffect(() => {
    const el = processListBoxRef.current;
    if (!el) return;
    const recompute = () => {
      const h = el.clientHeight;
      if (h <= 0) return;
      // Subtract list header (20px + 6px gap) and CPU residual row (34px + 6px gap) when active
      const reserved = 26 + (metric === "cpu" ? 40 : 0);
      const avail = Math.max(0, h - reserved);
      const fit = Math.max(5, Math.floor((avail + 6) / 62));
      setDefaultProcessLimit((prev) => (prev === fit ? prev : fit));
    };
    recompute();
    const ro = new ResizeObserver(recompute);
    ro.observe(el);
    return () => ro.disconnect();
  }, [metric]);

  const detectedSpikes = useMemo(() => {
    const out: HistoryPoint[] = [];
    for (const pt of slicedHistory) {
      if (pt.isSpike) out.push(pt);
    }
    return out.slice(-10).reverse();
  }, [slicedHistory]);

  const updateSpikesScrollState = useCallback(() => {
    const el = spikesScrollRef.current;
    if (!el) {
      setSpikesCanScrollLeft(false);
      setSpikesCanScrollRight(false);
      return;
    }
    setSpikesCanScrollLeft(el.scrollLeft > 2);
    setSpikesCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
  }, []);

  useEffect(() => {
    const el = spikesScrollRef.current;
    if (!el) {
      setSpikesCanScrollLeft(false);
      setSpikesCanScrollRight(false);
      return;
    }
    updateSpikesScrollState();
    const ro = new ResizeObserver(updateSpikesScrollState);
    ro.observe(el);
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (delta !== 0) {
        e.preventDefault();
        el.scrollLeft += delta;
        updateSpikesScrollState();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener("wheel", onWheel);
    };
  }, [detectedSpikes.length, updateSpikesScrollState]);

  const scrollSpikesBy = (offset: number) => {
    const el = spikesScrollRef.current;
    if (!el) return;
    el.scrollBy({ left: offset, behavior: "smooth" });
  };

  const selectSpikeWindow = (ts: number) => {
    if (slicedHistory.length === 0) return;
    const minTs = slicedHistory[0].timestampMs;
    const maxTs = slicedHistory[slicedHistory.length - 1].timestampMs;
    setSelectedRange({
      startMs: Math.max(minTs, ts - 2500),
      endMs: Math.min(maxTs, ts + 2500),
    });
  };

  const handleExportReport = async (format: "json" | "csv" | "md") => {
    setExportMenuOpen(false);
    const exportPoints =
      selectedRange != null && activePoints.length > 0
        ? activePoints
        : slicedHistory;
    // Always aggregate summary, range timestamps, and top processes over the exact exportPoints
    const expAnalytics = computeAnalytics(exportPoints);
    const tsTag = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const avgLabel = t("perf.avgPrefix");

    const extMap = {
      json: { ext: "json" as const, name: t("perf.export.filterJson") },
      csv: { ext: "csv" as const, name: t("perf.export.filterCsv") },
      md: { ext: "md" as const, name: t("perf.export.filterMd") },
    }[format];

    try {
      let content = "";
      if (format === "json") {
        content = JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            host: snapshot.system.hostname,
            os: snapshot.system.osName,
            metric,
            range: {
              startMs: expAnalytics.startMs,
              endMs: expAnalytics.endMs,
              samples: exportPoints.length,
            },
            summary: {
              avgCpu: Number(expAnalytics.avgCpu.toFixed(2)),
              maxCpu: Number(expAnalytics.maxCpu.toFixed(2)),
              avgRam: Number(expAnalytics.avgRam.toFixed(2)),
              maxRam: Number(expAnalytics.maxRam.toFixed(2)),
              avgGpu: Number(expAnalytics.avgGpu.toFixed(2)),
              maxGpu: Number(expAnalytics.maxGpu.toFixed(2)),
              avgDiskMbPerSec: Number(expAnalytics.avgDisk.toFixed(2)),
              maxDiskMbPerSec: Number(expAnalytics.maxDisk.toFixed(2)),
              avgNetKbPerSec: Number(expAnalytics.avgNet.toFixed(2)),
              maxNetKbPerSec: Number(expAnalytics.maxNet.toFixed(2)),
            },
            topProcesses: expAnalytics.topProcesses,
            ...(metric === "ram" && ramRangeDiff ? { ramRangeDiff } : {}),
            spikes: exportPoints
              .filter((p) => p.isSpike)
              .map((p) => ({
                timestamp: new Date(p.timestampMs).toISOString(),
                reason: p.spikeReason,
                cpuPercent: p.cpuPercent,
                ramPercent: p.ramPercent,
                ramUsedBytes: getPointRamBytes(p),
                gpuPercent: p.gpuPercent,
              })),
            series: exportPoints.map((p) => ({
              timestampMs: p.timestampMs,
              cpuPercent: p.cpuPercent,
              ramPercent: p.ramPercent,
              ramUsedBytes: getPointRamBytes(p),
              gpuPercent: p.gpuPercent,
              diskMbPerSec: p.diskMbPerSec,
              netKbPerSec: p.netKbPerSec,
              isSpike: p.isSpike,
              spikeReason: p.spikeReason,
            })),
          },
          null,
          2
        );
      } else if (format === "csv") {
        const header =
          "timestamp,cpu_percent,ram_percent,gpu_percent,disk_mb_s,net_kb_s,is_spike,spike_reason";
        const lines = exportPoints.map((p) => {
          return `${new Date(p.timestampMs).toISOString()},${p.cpuPercent.toFixed(2)},${p.ramPercent.toFixed(2)},${p.gpuPercent.toFixed(2)},${p.diskMbPerSec.toFixed(2)},${p.netKbPerSec.toFixed(2)},${p.isSpike},${escapeCsvCell(p.spikeReason ?? "")}`;
        });
        content = [header, ...lines].join("\n");
      } else {
        const spikesList = exportPoints.filter((p) => p.isSpike);
        const mdLines = [
          t("perf.export.mdTitle", { metric: metricConfig.label }),
          "",
          `- **Host**: ${escapeMdCell(snapshot.system.hostname)} (${escapeMdCell(snapshot.system.osName)})`,
          `- **${t("perf.export.mdRange")}**: ${formatTimeShort(expAnalytics.startMs, language)} – ${formatTimeShort(expAnalytics.endMs, language)} (${exportPoints.length} Samples)`,
          `- **CPU**: ${avgLabel} ${expAnalytics.avgCpu.toFixed(1)}% / Max ${expAnalytics.maxCpu.toFixed(1)}%`,
          `- **RAM**: ${
            metric === "ram" && ramRangeDiff
              ? `${formatBytes(ramRangeDiff.startUsedBytes)} (${ramRangeDiff.startPercent.toFixed(1)}%) → ${formatBytes(ramRangeDiff.endUsedBytes)} (${ramRangeDiff.endPercent.toFixed(1)}%) · Delta ${formatSignedBytes(ramRangeDiff.deltaUsedBytes)} / Peak ${formatBytes(ramRangeDiff.peakUsedBytes)}`
              : `${avgLabel} ${expAnalytics.avgRam.toFixed(1)}% (${formatBytes((expAnalytics.avgRam / 100) * totalRamBytes)}) / Max ${expAnalytics.maxRam.toFixed(1)}% (${formatBytes((expAnalytics.maxRam / 100) * totalRamBytes)})`
          }`,
          `- **GPU**: ${avgLabel} ${expAnalytics.avgGpu.toFixed(1)}% / Max ${expAnalytics.maxGpu.toFixed(1)}%`,
          `- **Disk**: ${avgLabel} ${expAnalytics.avgDisk.toFixed(1)} MB/s / Peak ${expAnalytics.maxDisk.toFixed(1)} MB/s`,
          `- **${t("perf.metric.net")}**: ${avgLabel} ${expAnalytics.avgNet.toFixed(0)} KB/s / Peak ${expAnalytics.maxNet.toFixed(0)} KB/s`,
          "",
          ...(metric === "ram" && ramRangeDiff
            ? [
                t("perf.export.mdRamDiff"),
                "",
                t("perf.export.mdRamDiffHeader"),
                "|---|---:|---|---:|---:|---:|---:|",
                ...ramRangeDiff.changes.slice(0, 40).map(
                  (c) =>
                    `| ${escapeMdCell(c.name)} | ${c.pid} | ${c.status} | ${formatBytes(c.startBytes)} | ${formatBytes(c.endBytes)} | ${formatSignedBytes(c.deltaBytes)} | ${formatBytes(c.peakBytes)} |`
                ),
              ]
            : [
                t("perf.export.mdTopProcs", { metric: metricConfig.label }),
                "",
                t("perf.export.mdTableHeader"),
                "|---|---:|---:|---:|---:|",
                ...expAnalytics.topProcesses.map(
                  (p) =>
                    `| ${escapeMdCell(p.name)} | ${p.pid} | ${p.avgCpu.toFixed(1)}% | ${p.maxCpu.toFixed(1)}% | ${formatBytes(p.avgRamBytes)} |`
                ),
              ]),
        ];
        if (spikesList.length > 0) {
          mdLines.push(
            "",
            t("perf.export.mdSpikes"),
            "",
            ...spikesList.map(
              (s) =>
                `- **${formatTimeShort(s.timestampMs, language)}** — ${escapeMdCell(localizeSpikeReason(s.spikeReason, language) || t("perf.export.spikeFallback"))} (CPU ${s.cpuPercent.toFixed(1)}%, RAM ${s.ramPercent.toFixed(1)}%)`
            )
          );
        }
        content = mdLines.join("\n");
      }

      const savedPath = await api.exportReport(
        `spektr-performance-${metric}-${tsTag}.${extMap.ext}`,
        extMap.name,
        extMap.ext,
        content
      );
      if (!savedPath) return;
      onActionFeedback?.({
        ok: true,
        message: t("perf.export.success", { ext: extMap.ext.toUpperCase() }),
      });
    } catch (err) {
      onActionFeedback?.({
        ok: false,
        message: t("perf.export.failed", { err: String(err) }),
      });
    }
  };

  // Fixed-width metric filter tabs so values updating every second NEVER shift or flicker!
  const filterTabs = [
    {
      id: "cpu" as const,
      label: "CPU",
      val: `${snapshot.cpu.totalUsage.toFixed(0)}%`,
      color: "var(--accent-cpu)",
      widthClass: "w-[106px]",
    },
    {
      id: "ram" as const,
      label: "RAM",
      val: `${snapshot.memory.usagePercent.toFixed(0)}%`,
      color: "var(--accent-ram)",
      widthClass: "w-[108px]",
    },
    {
      id: "gpu" as const,
      label: "GPU",
      val:
        snapshot.gpu.usagePercent != null
          ? `${snapshot.gpu.usagePercent.toFixed(0)}%`
          : "–",
      color: "var(--accent-gpu)",
      widthClass: "w-[106px]",
    },
    {
      id: "disk" as const,
      label: "Disk",
      val: `${(snapshot.disk.activePercent ?? 0).toFixed(0)}%`,
      color: "var(--accent-disk)",
      widthClass: "w-[106px]",
    },
    {
      id: "net" as const,
      label: t("perf.metric.netShort"),
      val: formatSpeed(
        snapshot.network.rxBytesPerSec + snapshot.network.txBytesPerSec
      ),
      color: "var(--accent-net)",
      widthClass: "w-[146px]",
    },
  ];

  const maxNetInList = Math.max(
    1024,
    ...displayedProcesses.map((p) => p.maxNetBytes)
  );
  const maxDiskInList = Math.max(
    1024,
    ...displayedProcesses.map((p) => p.maxDiskBytes)
  );

  return (
    <div className="min-h-full flex flex-col gap-4">
      {/* Top Bar: Fixed-width Resource Selector + Time Window */}
      <div className="flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-1.5 flex-wrap">
          {filterTabs.map((tab) => {
            const active = metric === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => selectMetric(tab.id)}
                className={`${tab.widthClass} shrink-0 px-3 py-2 rounded-xl border text-xs font-semibold flex items-center justify-between gap-1.5 transition-[background-color,border-color,box-shadow,transform] duration-150 hover:-translate-y-0.5 active:scale-[0.98] cursor-pointer tabular-nums`}
                style={{
                  backgroundColor: active
                    ? "var(--bg-surface-solid)"
                    : "var(--bg-surface)",
                  borderColor: active ? tab.color : "var(--border-subtle)",
                  color: active ? tab.color : "var(--text-secondary)",
                  boxShadow: active ? "var(--shadow-card)" : "none",
                }}
              >
                <span className="flex items-center gap-1.5 shrink-0">
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: tab.color }}
                  />
                  <span>{tab.label}</span>
                </span>
                <span className="opacity-85 text-right truncate">{tab.val}</span>
              </button>
            );
          })}
        </div>

        {/* Time Window + Export */}
        <div className="flex items-center gap-2 shrink-0">
          <div
            className="flex items-center p-1 rounded-xl border gap-0.5 text-xs shrink-0"
            style={{
              backgroundColor: "var(--bg-surface)",
              borderColor: "var(--border-subtle)",
            }}
          >
            {(
              [
                { sec: 60, label: "1 Min" },
                { sec: 300, label: "5 Min" },
                { sec: 900, label: "15 Min" },
              ] as const
            ).map((w) => (
              <button
                key={w.sec}
                onClick={() => {
                  setWindowSec(w.sec);
                  setSelectedRange(null);
                }}
                className="relative px-2.5 py-1 rounded-lg font-medium cursor-pointer transition-colors"
                style={{
                  color:
                    windowSec === w.sec
                      ? "var(--text-primary)"
                      : "var(--text-muted)",
                }}
              >
                {windowSec === w.sec && (
                  <motion.div
                    layoutId="perfTimeWindowPill"
                    transition={{ type: "spring", stiffness: 460, damping: 34 }}
                    className="absolute inset-0 rounded-lg"
                    style={{ backgroundColor: "var(--bg-surface-active)" }}
                  />
                )}
                <span className="relative z-10">{w.label}</span>
              </button>
            ))}
          </div>

          <div className="relative" ref={exportMenuRef}>
            <button
              onClick={() => setExportMenuOpen((v) => !v)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-medium cursor-pointer transition-[background-color,transform] duration-150 hover:bg-[var(--bg-surface-hover)] active:scale-95"
              style={{
                backgroundColor: "var(--bg-surface)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
              title={t("perf.exportTooltip")}
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export</span>
            </button>
            <AnimatePresence>
            {exportMenuOpen && (
              <motion.div
                key="perf-export-menu"
                initial={{ opacity: 0, scale: 0.95, y: -4 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: -2 }}
                transition={{ duration: 0.13, ease: [0.16, 1, 0.3, 1] }}
                className="absolute right-0 mt-1.5 w-44 rounded-xl border p-1 z-30 flex flex-col gap-0.5 text-xs"
                style={{
                  transformOrigin: "top right",
                  backgroundColor: "var(--bg-drawer)",
                  borderColor: "var(--border-strong)",
                  boxShadow: "var(--shadow-float)",
                }}
              >
                <button
                  onClick={() => handleExportReport("md")}
                  className="px-2.5 py-1.5 rounded-lg text-left hover:bg-[var(--bg-surface-hover)] cursor-pointer font-medium"
                >
                  {t("perf.export.md")}
                </button>
                <button
                  onClick={() => handleExportReport("csv")}
                  className="px-2.5 py-1.5 rounded-lg text-left hover:bg-[var(--bg-surface-hover)] cursor-pointer font-medium"
                >
                  {t("perf.export.csv")}
                </button>
                <button
                  onClick={() => handleExportReport("json")}
                  className="px-2.5 py-1.5 rounded-lg text-left hover:bg-[var(--bg-surface-hover)] cursor-pointer font-medium"
                >
                  {t("perf.export.json")}
                </button>
              </motion.div>
            )}
            </AnimatePresence>
          </div>
        </div>
      </div>

      {/* Main Chart + Range/Spike Analytics Panel — Automatically fills exact remaining viewport height without page overflow */}
      <div className="xl:flex-1 xl:min-h-[460px] relative">
        <div className="xl:absolute xl:inset-0 grid grid-cols-1 xl:grid-cols-[1fr_365px] 2xl:grid-cols-[1fr_410px] gap-4 items-stretch">
          <div className="fluent-card p-4 flex flex-col gap-2.5 h-[500px] xl:h-full overflow-hidden min-w-0">
          <div className="h-[32px] shrink-0 flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="shrink-0" style={{ color: metricConfig.color }}>
                {metricConfig.icon}
              </span>
              <h3 className="text-sm font-semibold truncate">
                {t("perf.chartTitle", { metric: metricConfig.label })}
              </h3>
              {metric === "gpu" && activeGpuSeries !== "overall" && (
                <button
                  onClick={handleResetGpuSeries}
                  className="px-2 py-0.5 rounded-md text-[10px] font-semibold cursor-pointer shrink-0 whitespace-nowrap transition-opacity hover:opacity-85"
                  style={{
                    backgroundColor: "var(--accent-gpu-soft)",
                    color: "var(--accent-gpu)",
                  }}
                  title={t("perf.backToOverallTooltip")}
                >
                  {t("perf.backToOverall")}
                </button>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {metric === "disk" && (
                <div
                  className="flex items-center p-0.5 rounded-lg border text-[11px]"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <button
                    onClick={() => setDiskChartMode("active")}
                    className="relative px-2 py-0.5 rounded-md font-medium cursor-pointer transition-colors"
                    style={{
                      color:
                        diskChartMode === "active"
                          ? "var(--accent-disk)"
                          : "var(--text-muted)",
                    }}
                  >
                    {diskChartMode === "active" && (
                      <motion.div
                        layoutId="perfDiskModePill"
                        transition={{ type: "spring", stiffness: 460, damping: 34 }}
                        className="absolute inset-0 rounded-md"
                        style={{ backgroundColor: "var(--bg-surface-active)" }}
                      />
                    )}
                    <span className="relative z-10">{t("perf.diskMode.active")}</span>
                  </button>
                  <button
                    onClick={() => setDiskChartMode("throughput")}
                    className="relative px-2 py-0.5 rounded-md font-medium cursor-pointer transition-colors"
                    style={{
                      color:
                        diskChartMode === "throughput"
                          ? "var(--accent-disk)"
                          : "var(--text-muted)",
                    }}
                  >
                    {diskChartMode === "throughput" && (
                      <motion.div
                        layoutId="perfDiskModePill"
                        transition={{ type: "spring", stiffness: 460, damping: 34 }}
                        className="absolute inset-0 rounded-md"
                        style={{ backgroundColor: "var(--bg-surface-active)" }}
                      />
                    )}
                    <span className="relative z-10">{t("perf.diskMode.throughput")}</span>
                  </button>
                </div>
              )}
              {metric === "ram" && (
                <div
                  className="text-xs font-semibold tabular-nums whitespace-nowrap px-2 py-0.5 rounded-lg border"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                    color: "var(--text-secondary)",
                  }}
                >
                  {formatBytes(snapshot.memory.usedBytes)} /{" "}
                  {formatBytes(snapshot.memory.totalBytes)}
                </div>
              )}
              <div
                className="text-2xl font-bold tabular-nums shrink-0 min-w-[88px] text-right whitespace-nowrap"
                style={{ color: metricConfig.color }}
              >
                {metricConfig.current}
              </div>
            </div>
          </div>

          <div className="flex-1 min-h-0 w-full">
            <InteractiveAreaChart
              data={chartHistory}
              valueSelector={metricConfig.selector}
              color={metricConfig.color}
              unit={metricConfig.unit}
              maxValue={metricConfig.max}
              height={344}
              fillHeight
              selectedRange={selectedRange}
              onSelectRange={setSelectedRange}
              onHoverPoint={setHoverPoint}
              isFrozen={isChartFrozen}
              onInteractionActiveChange={handleChartInteractionChange}
              secondaryYTickFormatter={ramSecondaryYTickFormatter}
              formatPointValue={ramFormatPointValue}
              formatRangeSub={ramFormatRangeSub}
            />
          </div>

          {/* Selection / Status Strip — ALWAYS rendered with fixed height so hover/selection NEVER shifts layout */}
          <div
            className="h-[30px] shrink-0 flex items-center justify-between gap-2 px-3 rounded-xl border text-xs overflow-hidden"
            style={
              isPinned
                ? {
                    backgroundColor: `color-mix(in srgb, ${metricConfig.color} 10%, transparent)`,
                    borderColor: `color-mix(in srgb, ${metricConfig.color} 32%, transparent)`,
                  }
                : {
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                    color: "var(--text-muted)",
                  }
            }
          >
            <span className="tabular-nums font-medium truncate">
              {isPinned ? (
                isRangeMode ? (
                  <>
                    {t("perf.status.selectedRange")}{" "}
                    <strong>
                      {formatTimeShort(analytics.startMs, language)} –{" "}
                      {formatTimeShort(analytics.endMs, language)}
                    </strong>{" "}
                    ({analytics.durationSec}s)
                    {metric === "ram" && (
                      <>
                        {" · "}
                        <span>
                          {formatBytes(ramRangeStartBytes)} →{" "}
                          {formatBytes(ramRangeEndBytes)}
                        </span>{" "}
                        <strong style={{ color: ramDeltaColor }}>
                          ({formatSignedBytes(ramRangeDeltaBytes)})
                        </strong>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    {t("perf.status.pinnedPoint")}{" "}
                    <strong>
                      {formatTimeShort(analytics.startMs, language)}
                    </strong>
                    {metric === "ram" && (
                      <>
                        {" — "}
                        {analytics.avgRam.toFixed(1)}% (
                        {formatBytes(activeRamUsedBytes)} /{" "}
                        {formatBytes(totalRamBytes)})
                      </>
                    )}
                  </>
                )
              ) : hoverPoint ? (
                <>
                  {t("perf.status.previewAt")}{" "}
                  <strong style={{ color: "var(--text-primary)" }}>
                    {formatTimeShort(hoverPoint.timestampMs, language)}
                  </strong>{" "}
                  —{" "}
                  {metric === "ram"
                    ? `${hoverPoint.ramPercent.toFixed(1)}% (${formatBytes(getPointRamBytes(hoverPoint))} / ${formatBytes(totalRamBytes)})`
                    : `${metricConfig.selector(hoverPoint).toFixed(1)} ${metricConfig.unit}`}
                </>
              ) : (
                t("perf.status.liveHint")
              )}
            </span>
            {isPinned ? (
              <button
                onClick={() => setSelectedRange(null)}
                className="flex items-center gap-1 text-[11px] font-semibold cursor-pointer hover:underline shrink-0 whitespace-nowrap"
                style={{ color: metricConfig.color }}
              >
                <X className="w-3.5 h-3.5" />
                {t("perf.status.clearSelection")}
              </button>
            ) : isChartFrozen ? (
              <span
                className="flex items-center gap-1 text-[11px] font-semibold tabular-nums shrink-0 whitespace-nowrap"
                style={{ color: metricConfig.color }}
              >
                <Lock className="w-3 h-3 shrink-0" />
                {t("chart.hoverPauseBadge")}
              </span>
            ) : (
              <span className="text-[11px] tabular-nums shrink-0 whitespace-nowrap opacity-75">
                {chartHistory.length} Samples
              </span>
            )}
          </div>

          {/* Detected Spikes Strip — Single-line horizontal scroll with pinned label & arrow controls */}
          <div
            className="h-[32px] shrink-0 pt-1.5 border-t flex items-center gap-1.5 min-w-0 overflow-hidden"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            {detectedSpikes.length > 0 ? (
              <>
                <span
                  className="text-[11px] font-semibold flex items-center gap-1 shrink-0 whitespace-nowrap"
                  style={{ color: "var(--accent-danger)" }}
                >
                  <AlertTriangle className="w-3.5 h-3.5" />{" "}
                  {t("perf.spikesLabel")}
                </span>
                {spikesCanScrollLeft && (
                  <button
                    type="button"
                    onClick={() => scrollSpikesBy(-180)}
                    className="w-5 h-5 rounded-md flex items-center justify-center shrink-0 cursor-pointer transition-colors hover:bg-[var(--bg-surface-hover)]"
                    style={{ color: "var(--text-secondary)" }}
                    title={t("perf.spikesScrollLeft")}
                    aria-label={t("perf.spikesScrollLeft")}
                  >
                    <CaretLeft weight="bold" className="w-3 h-3" />
                  </button>
                )}
                <div
                  ref={spikesScrollRef}
                  onScroll={updateSpikesScrollState}
                  className="flex-1 min-w-0 flex items-center gap-1.5 flex-nowrap overflow-x-auto no-scrollbar"
                >
                  {detectedSpikes.map((point) => {
                    const isIncluded =
                      selectedRange != null &&
                      point.timestampMs >= selectedRange.startMs &&
                      point.timestampMs <= selectedRange.endMs;
                    return (
                      <button
                        key={point.timestampMs}
                        onClick={() => selectSpikeWindow(point.timestampMs)}
                        className="px-2 py-0.5 rounded-md text-[11px] font-medium cursor-pointer transition-colors whitespace-nowrap shrink-0"
                        style={{
                          backgroundColor: isIncluded
                            ? "var(--accent-danger)"
                            : "var(--accent-danger-soft)",
                          color: isIncluded ? "#ffffff" : "var(--accent-danger)",
                        }}
                      >
                        {formatTimeShort(point.timestampMs, language)}
                        {point.spikeReason
                          ? ` • ${localizeSpikeReason(point.spikeReason, language)}`
                          : ""}
                      </button>
                    );
                  })}
                </div>
                {spikesCanScrollRight && (
                  <button
                    type="button"
                    onClick={() => scrollSpikesBy(180)}
                    className="w-5 h-5 rounded-md flex items-center justify-center shrink-0 cursor-pointer transition-colors hover:bg-[var(--bg-surface-hover)]"
                    style={{ color: "var(--text-secondary)" }}
                    title={t("perf.spikesScrollRight")}
                    aria-label={t("perf.spikesScrollRight")}
                  >
                    <CaretRight weight="bold" className="w-3 h-3" />
                  </button>
                )}
              </>
            ) : (
              <div
                className="text-[11px] truncate"
                style={{ color: "var(--text-muted)" }}
              >
                {t("perf.noSpikes")}
              </div>
            )}
          </div>
        </div>

        {/* Right Panel: Metric-specific Top Processes & Range Analytics — Matches chart card height */}
        <div className="fluent-card p-4 flex flex-col gap-3 h-[500px] xl:h-full overflow-hidden min-w-0">
          <div className="h-[40px] shrink-0 flex items-center justify-between gap-2 min-w-0">
            <div className="min-w-0">
              <h3 className="text-sm font-semibold flex items-center gap-1.5 truncate">
                <History
                  className="w-4 h-4 shrink-0"
                  style={{ color: metricConfig.color }}
                />
                <span className="truncate">
                  {isRamRangeDiffMode
                    ? t("perf.panel.ramDiffTitle")
                    : isRangeMode
                      ? t("perf.panel.rangeTitle")
                      : t("perf.panel.liveTitle")}
                </span>
              </h3>
              <p
                className="text-[11px] tabular-nums mt-0.5 truncate"
                style={{ color: "var(--text-muted)" }}
              >
                {isRangeMode
                  ? `${formatTimeShort(analytics.startMs, language)} – ${formatTimeShort(analytics.endMs, language)} (${analytics.durationSec}s)`
                  : isPinned
                    ? t("perf.panel.snapshotAt", {
                        time: formatTimeShort(analytics.startMs, language),
                      })
                    : hoverPoint
                      ? t("perf.panel.previewAt", {
                          time: formatTimeShort(analytics.startMs, language),
                        })
                      : `Live (${formatTimeShort(analytics.startMs, language)})`}
              </p>
            </div>
            <button
              onClick={() => setSelectedRange(null)}
              tabIndex={isPinned ? 0 : -1}
              aria-hidden={!isPinned}
              className={`text-[11px] font-semibold hover:underline cursor-pointer shrink-0 whitespace-nowrap ${
                isPinned ? "" : "invisible pointer-events-none"
              }`}
              style={{ color: "var(--accent-cpu)" }}
            >
              Live
            </button>
          </div>

          {/* Summary Stat Cards — Fixed height & nowrap so range/hover toggles never shift */}
          <div className="grid grid-cols-3 gap-1.5 text-center tabular-nums shrink-0">
            <div
              className="h-[52px] px-1.5 py-1.5 rounded-lg border flex flex-col justify-center overflow-hidden"
              style={{
                backgroundColor: "var(--bg-subtle)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div
                className="text-[10px] whitespace-nowrap truncate"
                style={{ color: "var(--text-muted)" }}
              >
                CPU {isRangeMode ? `(${t("perf.avgPrefix")} / Max)` : ""}
              </div>
              <div
                className="text-xs font-bold mt-0.5 whitespace-nowrap truncate"
                style={{ color: "var(--accent-cpu)" }}
              >
                {isRangeMode
                  ? `${analytics.avgCpu.toFixed(0)}% / ${analytics.maxCpu.toFixed(0)}%`
                  : `${analytics.avgCpu.toFixed(1)}%`}
              </div>
            </div>
            <div
              className="h-[52px] px-1.5 py-1.5 rounded-lg border flex flex-col justify-center overflow-hidden"
              style={{
                backgroundColor: "var(--bg-subtle)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div
                className="text-[10px] whitespace-nowrap truncate"
                style={{ color: "var(--text-muted)" }}
              >
                {isRamRangeDiffMode
                  ? "RAM (Δ)"
                  : isRangeMode
                    ? `RAM (${t("perf.avgPrefix")} / Max)`
                    : `RAM · ${formatBytes(activeRamUsedBytes)}`}
              </div>
              <div
                className="text-xs font-bold mt-0.5 whitespace-nowrap truncate"
                style={{
                  color: isRamRangeDiffMode ? ramDeltaColor : "var(--accent-ram)",
                }}
              >
                {isRamRangeDiffMode
                  ? formatSignedBytes(ramRangeDeltaBytes)
                  : isRangeMode
                    ? `${analytics.avgRam.toFixed(0)}% / ${analytics.maxRam.toFixed(0)}%`
                    : `${analytics.avgRam.toFixed(1)}%`}
              </div>
            </div>
            <div
              className="h-[52px] px-1.5 py-1.5 rounded-lg border flex flex-col justify-center overflow-hidden"
              style={{
                backgroundColor: "var(--bg-subtle)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div
                className="text-[10px] whitespace-nowrap truncate"
                style={{ color: "var(--text-muted)" }}
              >
                {metric === "gpu" ? activeGpuMeta.shortLabel : "GPU"}{" "}
                {isRangeMode ? `(${t("perf.avgPrefix")} / Max)` : ""}
              </div>
              <div
                className="text-xs font-bold mt-0.5 whitespace-nowrap truncate"
                style={{ color: "var(--accent-gpu)" }}
              >
                {metric === "gpu"
                  ? isRangeMode
                    ? `${analytics.avgGpuSelected.toFixed(0)}% / ${analytics.maxGpuSelected.toFixed(0)}%`
                    : `${analytics.avgGpuSelected.toFixed(0)}%`
                  : isRangeMode
                    ? `${analytics.avgGpu.toFixed(0)}% / ${analytics.maxGpu.toFixed(0)}%`
                    : `${analytics.avgGpu.toFixed(0)}%`}
              </div>
            </div>
          </div>

          {/* Extra GPU Engine breakdown for the selected point/range when GPU tab is active */}
          {metric === "gpu" && (
            <div
              className="shrink-0 px-3 py-2 rounded-lg border text-[11px] flex flex-col gap-1 tabular-nums"
              style={{
                backgroundColor: "var(--bg-subtle)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate" style={{ color: "var(--text-muted)" }}>
                  {activeGpuSeries === "overall"
                    ? "Engines (3D · Copy · Enc · Dec)"
                    : `${t("perf.gpuOverall")} · ${gpuSeriesLabel(activeGpuSeries)}`}
                </span>
                <span
                  className="font-semibold shrink-0 whitespace-nowrap"
                  style={{ color: "var(--accent-gpu)" }}
                >
                  {activeGpuSeries === "overall"
                    ? `${analytics.avgGpu3d.toFixed(0)}% · ${analytics.avgGpuCopy.toFixed(0)}% · ${analytics.avgGpuEncode.toFixed(0)}% · ${analytics.avgGpuDecode.toFixed(0)}%`
                    : isRangeMode
                      ? `${analytics.avgGpu.toFixed(0)}% · ${t("perf.avgPrefix")} ${analytics.avgGpuSelected.toFixed(0)}%`
                      : `${analytics.avgGpu.toFixed(0)}% · ${analytics.avgGpuSelected.toFixed(0)}%`}
                </span>
              </div>
            </div>
          )}

          {/* Extra RAM Range Delta summary when RAM range is selected */}
          {isRamRangeDiffMode && (
            <div
              className="shrink-0 px-3 py-2 rounded-lg border text-[11px] flex flex-col gap-1 tabular-nums"
              style={{
                backgroundColor: "var(--bg-subtle)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate" style={{ color: "var(--text-muted)" }}>
                  {t("perf.ram.rangeFlow")}
                </span>
                <span className="font-semibold shrink-0 whitespace-nowrap">
                  {formatBytes(ramRangeStartBytes)} ({ramRangeStartPct.toFixed(0)}%) →{" "}
                  {formatBytes(ramRangeEndBytes)} ({ramRangeEndPct.toFixed(0)}%)
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="truncate" style={{ color: "var(--text-muted)" }}>
                  {t("perf.ram.rangeDelta")}
                </span>
                <span
                  className="font-bold shrink-0 whitespace-nowrap"
                  style={{ color: ramDeltaColor }}
                >
                  {formatSignedBytes(ramRangeDeltaBytes)} (
                  {ramRangeDeltaPct >= 0 ? "+" : ""}
                  {ramRangeDeltaPct.toFixed(1)}%)
                  {ramRangePeakBytes >
                    Math.max(ramRangeStartBytes, ramRangeEndBytes) +
                      16 * 1024 * 1024 && (
                    <span
                      className="font-medium ml-1.5"
                      style={{ color: "var(--text-muted)" }}
                    >
                      · {t("perf.ram.rangePeak")} {formatBytes(ramRangePeakBytes)}
                    </span>
                  )}
                </span>
              </div>
              {ramRangeDiff && (
                <div
                  className="flex items-center flex-wrap gap-x-2.5 gap-y-0.5 pt-1 mt-0.5 border-t text-[10px]"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <span className="font-semibold" style={{ color: "#0ea5e9" }}>
                    {t("perf.ram.summaryStarted", {
                      count: ramRangeDiff.startedCount,
                    })}
                    {ramRangeDiff.startedTotalBytes > 0
                      ? ` (+${formatBytes(ramRangeDiff.startedTotalBytes)})`
                      : ""}
                  </span>
                  <span className="font-semibold" style={{ color: "#10b981" }}>
                    {t("perf.ram.summaryExited", {
                      count: ramRangeDiff.exitedCount,
                    })}
                    {ramRangeDiff.exitedTotalBytes > 0
                      ? ` (-${formatBytes(ramRangeDiff.exitedTotalBytes)})`
                      : ""}
                  </span>
                  <span
                    className="font-medium"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {t("perf.ram.summaryChanged", {
                      count: ramDiffChangedCount,
                    })}
                  </span>
                  {ramRangeDiff.transientCount > 0 && (
                    <span className="font-semibold" style={{ color: "#f59e0b" }}>
                      {t("perf.ram.summaryTransient", {
                        count: ramRangeDiff.transientCount,
                      })}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Extra RAM Commit & Pool details when RAM tab is selected (Live / single point) */}
          {metric === "ram" &&
            !isRamRangeDiffMode &&
            ((snapshot.memory.commitTotalBytes ?? 0) > 0 ||
              (snapshot.memory.pagedPoolBytes ?? 0) > 0 ||
              (snapshot.memory.nonPagedPoolBytes ?? 0) > 0) && (
              <div
                className="shrink-0 px-3 py-2 rounded-lg border text-[11px] flex flex-col gap-1 tabular-nums"
                style={{
                  backgroundColor: "var(--bg-subtle)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                {(snapshot.memory.commitTotalBytes ?? 0) > 0 && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate" style={{ color: "var(--text-muted)" }}>
                      {t("perf.ram.commit")}
                    </span>
                    <span
                      className="font-semibold shrink-0 whitespace-nowrap"
                      style={{ color: "var(--accent-ram)" }}
                    >
                      {formatBytes(snapshot.memory.commitTotalBytes ?? 0)}
                      {(snapshot.memory.commitLimitBytes ?? 0) > 0
                        ? ` / ${formatBytes(snapshot.memory.commitLimitBytes ?? 0)}`
                        : ""}
                    </span>
                  </div>
                )}
                {((snapshot.memory.pagedPoolBytes ?? 0) > 0 ||
                  (snapshot.memory.nonPagedPoolBytes ?? 0) > 0) && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate" style={{ color: "var(--text-muted)" }}>
                      {t("perf.ram.pool")}
                    </span>
                    <span className="font-medium shrink-0 whitespace-nowrap">
                      {formatBytes(snapshot.memory.pagedPoolBytes ?? 0)} /{" "}
                      {formatBytes(snapshot.memory.nonPagedPoolBytes ?? 0)}
                    </span>
                  </div>
                )}
              </div>
            )}

          {/* Extra Disk / Net stats when Disk or Net tab is selected */}
          {metric === "disk" && (
            <div
              className="shrink-0 px-3 py-2 rounded-lg border text-[11px] flex flex-col gap-1 tabular-nums"
              style={{
                backgroundColor: "var(--bg-subtle)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate" style={{ color: "var(--text-muted)" }}>
                  {t("perf.disk.activeAndResp")}
                </span>
                <span
                  className="font-bold shrink-0 whitespace-nowrap"
                  style={{ color: metricConfig.color }}
                >
                  {isLiveMode
                    ? `${(snapshot.disk.activePercent ?? 0).toFixed(0)}% · ${(snapshot.disk.avgResponseMs ?? 0).toFixed(1)} ms`
                    : isRangeMode
                      ? `${analytics.avgDiskActive.toFixed(0)}% / ${analytics.maxDiskActive.toFixed(0)}% · ${analytics.avgDiskResp.toFixed(1)} ms`
                      : `${analytics.avgDiskActive.toFixed(0)}% · ${analytics.avgDiskResp.toFixed(1)} ms`}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="truncate" style={{ color: "var(--text-muted)" }}>
                  {isRangeMode
                    ? t("perf.disk.throughputRange")
                    : t("perf.disk.readWrite")}
                </span>
                <span className="font-semibold shrink-0 whitespace-nowrap">
                  {isRangeMode
                    ? `${analytics.avgDisk.toFixed(1)} / ${analytics.maxDisk.toFixed(1)} MB/s`
                    : isLiveMode
                      ? `${formatSpeed(snapshot.disk.readBytesPerSec)} / ${formatSpeed(snapshot.disk.writeBytesPerSec)}`
                      : `${formatSpeed(analytics.avgDiskReadBytes)} / ${formatSpeed(analytics.avgDiskWriteBytes)}`}
                </span>
              </div>
            </div>
          )}

          {metric === "net" && (
            <div
              className="shrink-0 px-3 py-2 rounded-lg border text-[11px] flex flex-col gap-1 tabular-nums"
              style={{
                backgroundColor: "var(--bg-subtle)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate" style={{ color: "var(--text-muted)" }}>
                  {isRangeMode
                    ? t("perf.disk.throughputRange")
                    : t("perf.net.throughputLive")}
                </span>
                <span
                  className="font-bold shrink-0 whitespace-nowrap"
                  style={{ color: metricConfig.color }}
                >
                  {isRangeMode
                    ? `${formatSpeed(analytics.avgNet * 1024)} / ${formatSpeed(analytics.maxNet * 1024)}`
                    : isLiveMode
                      ? formatSpeed(
                          snapshot.network.rxBytesPerSec +
                            snapshot.network.txBytesPerSec
                        )
                      : formatSpeed(analytics.avgNet * 1024)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span
                  className="truncate"
                  style={{ color: "var(--text-muted)" }}
                >
                  Download / Upload
                </span>
                <span className="font-semibold shrink-0 whitespace-nowrap">
                  {isLiveMode
                    ? `↓ ${formatSpeed(snapshot.network.rxBytesPerSec)} · ↑ ${formatSpeed(snapshot.network.txBytesPerSec)}`
                    : `↓ ${formatSpeed(analytics.avgNetRxBytes)} · ↑ ${formatSpeed(analytics.avgNetTxBytes)}`}
                </span>
              </div>
            </div>
          )}

          {/* Metric-Specific Top Processes List — Flex-1 scrollable inside height-locked card */}
          <div ref={processListBoxRef} className="flex-1 min-h-0 flex flex-col gap-1.5">
            {isRamRangeDiffMode ? (
              <>
                <div className="shrink-0 flex flex-col gap-1.5">
                  <div className="h-5 flex items-center justify-between gap-2">
                    <div
                      className="text-[10px] font-semibold uppercase tracking-wider truncate whitespace-nowrap"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("perf.ram.diffListTitle")}
                    </div>
                    <span
                      className="text-[10px] tabular-nums shrink-0 whitespace-nowrap"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {ramRangeDiff
                        ? `${filteredRamChanges.length} / ${ramRangeDiff.changes.length}`
                        : ""}
                    </span>
                  </div>

                  {/* Lifecycle filter pills */}
                  {ramRangeDiff && (
                    <div className="flex items-center flex-wrap gap-1 text-[10px] tabular-nums">
                      {(
                        [
                          {
                            id: "all" as const,
                            label: t("perf.ram.filter.all", {
                              count: ramRangeDiff.changes.length,
                            }),
                            color: "var(--accent-ram)",
                            show: true,
                          },
                          {
                            id: "started" as const,
                            label: t("perf.ram.filter.started", {
                              count: ramRangeDiff.startedCount,
                            }),
                            color: "#0ea5e9",
                            show: true,
                          },
                          {
                            id: "exited" as const,
                            label: t("perf.ram.filter.exited", {
                              count: ramRangeDiff.exitedCount,
                            }),
                            color: "#ef4444",
                            show: true,
                          },
                          {
                            id: "changed" as const,
                            label: t("perf.ram.filter.changed", {
                              count: ramDiffChangedCount,
                            }),
                            color: "var(--accent-ram)",
                            show: true,
                          },
                          {
                            id: "transient" as const,
                            label: t("perf.ram.filter.transient", {
                              count: ramRangeDiff.transientCount,
                            }),
                            color: "#f59e0b",
                            show: ramRangeDiff.transientCount > 0,
                          },
                        ] as const
                      )
                        .filter((tab) => tab.show)
                        .map((tab) => {
                          const active = ramDiffFilter === tab.id;
                          return (
                            <button
                              key={tab.id}
                              type="button"
                              onClick={() => setRamDiffFilter(tab.id)}
                              className="px-2 py-0.5 rounded-md border font-semibold cursor-pointer transition-colors whitespace-nowrap"
                              style={{
                                backgroundColor: active
                                  ? `color-mix(in srgb, ${tab.color} 16%, transparent)`
                                  : "var(--bg-subtle)",
                                borderColor: active
                                  ? `color-mix(in srgb, ${tab.color} 45%, transparent)`
                                  : "var(--border-subtle)",
                                color: active ? tab.color : "var(--text-secondary)",
                              }}
                            >
                              {tab.label}
                            </button>
                          );
                        })}
                    </div>
                  )}
                </div>

                {filteredRamChanges.length === 0 ? (
                  <div
                    className="flex-1 min-h-0 p-4 rounded-xl border flex flex-col items-center justify-center gap-2 text-center text-xs"
                    style={{
                      backgroundColor: "var(--bg-subtle)",
                      borderColor: "var(--border-subtle)",
                      color: "var(--text-muted)",
                    }}
                  >
                    {ramRangeDiff && ramRangeDiff.changes.length > 0
                      ? t("perf.ram.diffFilterEmpty")
                      : t("perf.ram.diffEmpty")}
                  </div>
                ) : (
                  <div className="flex-1 min-h-0 overflow-y-auto stable-scroll pr-0.5 flex flex-col gap-1.5">
                    {filteredRamChanges.map((item) => {
                      const cat = getCategoryMeta(item.category);
                      const isStarted = item.status === "started";
                      const isExited = item.status === "exited";
                      const isTransient = item.status === "transient";
                      const isUnchangedSpike = item.status === "unchanged";

                      const badge = isStarted
                        ? {
                            text: t("perf.ram.status.started"),
                            bg: "rgba(14, 165, 233, 0.14)",
                            color: "#0ea5e9",
                          }
                        : isExited
                          ? {
                              text: t("perf.ram.status.exited"),
                              bg: "rgba(239, 68, 68, 0.13)",
                              color: "#ef4444",
                            }
                          : isTransient
                            ? {
                                text: t("perf.ram.status.transient"),
                                bg: "rgba(245, 158, 11, 0.15)",
                                color: "#f59e0b",
                              }
                            : null;

                      const primaryVal =
                        isTransient || isUnchangedSpike
                          ? `${t("perf.ram.rangePeak")} ${formatBytes(item.peakBytes)}`
                          : formatSignedBytes(item.deltaBytes);

                      const primaryColor =
                        isTransient || isUnchangedSpike
                          ? "#f59e0b"
                          : item.deltaBytes > 0
                            ? "var(--accent-danger)"
                            : item.deltaBytes < 0
                              ? "#10b981"
                              : "var(--text-secondary)";

                      const secondaryVal = isStarted
                        ? `0 → ${formatBytes(item.endBytes)}`
                        : isExited
                          ? `${formatBytes(item.startBytes)} → 0`
                          : isTransient
                            ? t("perf.ram.transientSpan")
                            : `${formatBytes(item.startBytes)} → ${formatBytes(item.endBytes)}`;

                      const subMeta = isStarted
                        ? t("perf.ram.startedAt", {
                            time: formatTimeShort(item.firstSeenMs, language),
                          })
                        : isExited
                          ? t("perf.ram.exitedAt", {
                              time: formatTimeShort(item.lastSeenMs, language),
                            })
                          : isTransient
                            ? `${formatTimeShort(item.firstSeenMs, language)}–${formatTimeShort(item.lastSeenMs, language)}`
                            : item.subtitle;

                      const impact =
                        isTransient || isUnchangedSpike
                          ? item.peakBytes
                          : Math.abs(item.deltaBytes);
                      const barPct = Math.min(
                        100,
                        Math.max(4, (impact / maxRamImpactInList) * 100)
                      );

                      const blameFallback: BlameProcess = {
                        pid: item.pid,
                        name: item.name,
                        subtitle: item.subtitle,
                        category: item.category,
                        cpuPercent: 0,
                        gpuPercent: 0,
                        memoryBytes: isExited
                          ? item.startBytes
                          : item.endBytes || item.peakBytes,
                        diskBytesPerSec: 0,
                        netConnections: 0,
                        netListeningPorts: 0,
                      };

                      const rowTooltip = `${item.name} (PID ${item.pid})${item.subtitle ? ` — ${item.subtitle}` : ""}\nStart: ${formatBytes(item.startBytes)} → Ende: ${formatBytes(item.endBytes)} (${formatSignedBytes(item.deltaBytes)})\nPeak: ${formatBytes(item.peakBytes)} · Min: ${formatBytes(item.minBytes)}`;

                      return (
                        <button
                          key={`${item.pid}-${item.status}-${item.firstSeenMs}`}
                          onClick={() => onInspectPid(item.pid, blameFallback)}
                          title={rowTooltip}
                          className="h-[58px] shrink-0 flex flex-col justify-between px-2.5 py-2 rounded-xl border text-left hover:bg-[var(--bg-surface-hover)] cursor-pointer transition-colors"
                          style={{
                            backgroundColor: "var(--bg-subtle)",
                            borderColor: "var(--border-subtle)",
                          }}
                        >
                          <div className="flex items-center justify-between gap-2 w-full min-w-0">
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className="w-2 h-2 rounded-full shrink-0"
                                style={{ backgroundColor: cat.color }}
                              />
                              <div className="min-w-0 leading-tight">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span className="text-xs font-semibold truncate">
                                    {item.name}
                                  </span>
                                  {badge && (
                                    <span
                                      className="text-[9px] px-1.5 py-0.5 rounded font-semibold shrink-0 leading-none"
                                      style={{
                                        backgroundColor: badge.bg,
                                        color: badge.color,
                                      }}
                                    >
                                      {badge.text}
                                    </span>
                                  )}
                                </div>
                                <div
                                  className="text-[10px] truncate mt-0.5 tabular-nums"
                                  style={{ color: "var(--text-muted)" }}
                                >
                                  PID {item.pid}
                                  {subMeta ? ` • ${subMeta}` : ""}
                                </div>
                              </div>
                            </div>

                            <div className="h-[30px] flex flex-col justify-center items-end shrink-0 tabular-nums leading-tight">
                              <div
                                className="text-xs font-bold whitespace-nowrap"
                                style={{ color: primaryColor }}
                              >
                                {primaryVal}
                              </div>
                              <div
                                className="text-[10px] whitespace-nowrap mt-0.5"
                                style={{ color: "var(--text-muted)" }}
                              >
                                {secondaryVal}
                              </div>
                            </div>
                          </div>

                          <div
                            className="h-1 w-full rounded-full overflow-hidden shrink-0"
                            style={{ backgroundColor: "var(--bg-surface-solid)" }}
                          >
                            <div
                              className="h-full w-full rounded-full origin-left transition-transform duration-300 ease-out"
                              style={{
                                transform: `scaleX(${Math.min(1, Math.max(0.02, barPct / 100))})`,
                                backgroundColor: primaryColor,
                              }}
                            />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            ) : (
              <>
            <div className="h-5 shrink-0 flex items-center justify-between gap-2">
              <div
                className="text-[10px] font-semibold uppercase tracking-wider truncate whitespace-nowrap"
                style={{ color: "var(--text-muted)" }}
              >
                {isRangeMode
                  ? metricConfig.listTitleRange
                  : metricConfig.listTitleSingle}
              </div>
              {totalAvailableProcesses > defaultProcessLimit && (
                <button
                  onClick={() => setShowAllProcesses((v) => !v)}
                  className="text-[11px] font-semibold hover:underline cursor-pointer shrink-0 whitespace-nowrap"
                  style={{ color: metricConfig.color }}
                >
                  {showAllProcesses
                    ? t("perf.showLess")
                    : t("perf.showAll", { count: totalAvailableProcesses })}
                </button>
              )}
            </div>

            {displayedProcesses.length === 0 ? (
              <div
                className="flex-1 min-h-0 p-4 rounded-xl border flex flex-col items-center justify-center gap-2.5 text-center text-xs"
                style={{
                  backgroundColor: "var(--bg-subtle)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-muted)",
                }}
              >
                {metric === "net" && !snapshot.network.perProcessAvailable ? (
                  <>
                    <Shield
                      className="w-5 h-5 opacity-80"
                      style={{ color: "var(--accent-net)" }}
                    />
                    <div className="font-semibold" style={{ color: "var(--text-primary)" }}>
                      {t("perf.net.adminTitle")}
                    </div>
                    <p className="text-[11px] leading-relaxed max-w-[260px]">
                      {t("perf.net.adminDesc")}
                    </p>
                    {onRestartAsAdmin && (
                      <button
                        onClick={onRestartAsAdmin}
                        className="mt-0.5 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-semibold text-white cursor-pointer transition-opacity hover:opacity-90"
                        style={{ backgroundColor: "var(--accent-net)" }}
                      >
                        <Shield className="w-3.5 h-3.5" />
                        {t("processes.restartAsAdmin")}
                      </button>
                    )}
                  </>
                ) : (
                  metricConfig.emptyText
                )}
              </div>
            ) : (
              <div className="flex-1 min-h-0 overflow-y-auto stable-scroll pr-0.5 flex flex-col gap-1.5">
                {displayedProcesses.map((bp) => {
                  const cat = getCategoryMeta(bp.category);

                  let primaryVal = "";
                  let secondaryVal = "";
                  let barPct = 4;

                  const avgPrefix = t("perf.avgPrefix");
                  if (metric === "ram") {
                    primaryVal = isRangeMode
                      ? `${avgPrefix} ${formatBytes(bp.avgRamBytes)}`
                      : formatBytes(bp.avgRamBytes);
                    if (isRangeMode && bp.maxRamBytes > bp.avgRamBytes * 1.03) {
                      secondaryVal = `Peak ${formatBytes(bp.maxRamBytes)}`;
                    }
                    barPct = Math.min(
                      100,
                      Math.max(
                        4,
                        (bp.avgRamBytes / Math.max(1, snapshot.memory.totalBytes)) *
                          300
                      )
                    );
                  } else if (metric === "gpu") {
                    primaryVal = isRangeMode
                      ? `${avgPrefix} ${bp.avgGpu.toFixed(1)}%`
                      : `${bp.avgGpu.toFixed(1)}%`;
                    if (isRangeMode) {
                      secondaryVal = `Peak ${bp.maxGpu.toFixed(1)}%`;
                    }
                    barPct = Math.min(
                      100,
                      Math.max(4, (bp.avgGpu / Math.max(10, analytics.maxGpu)) * 100)
                    );
                  } else if (metric === "disk") {
                    primaryVal = isRangeMode
                      ? `${avgPrefix} ${formatSpeed(bp.avgDiskBytes)}`
                      : formatSpeed(bp.avgDiskBytes);
                    if (isRangeMode) {
                      secondaryVal = `Peak ${formatSpeed(bp.maxDiskBytes)}`;
                    }
                    barPct = Math.min(
                      100,
                      Math.max(4, (bp.maxDiskBytes / maxDiskInList) * 100)
                    );
                  } else if (metric === "net") {
                    primaryVal = isRangeMode
                      ? `${avgPrefix} ${formatSpeed(bp.avgNetBytes)}`
                      : formatSpeed(bp.avgNetBytes);
                    if (isRangeMode) {
                      secondaryVal = `Peak ${formatSpeed(bp.maxNetBytes)}`;
                    } else {
                      secondaryVal = `↓ ${formatSpeed(bp.avgNetRxBytes)} · ↑ ${formatSpeed(bp.avgNetTxBytes)}`;
                    }
                    barPct = Math.min(
                      100,
                      Math.max(4, (bp.maxNetBytes / maxNetInList) * 100)
                    );
                  } else {
                    primaryVal = isRangeMode
                      ? `${avgPrefix} ${bp.avgCpu.toFixed(1)}%`
                      : `${bp.avgCpu.toFixed(1)}%`;
                    if (isRangeMode) {
                      secondaryVal = `Peak ${bp.maxCpu.toFixed(1)}%`;
                    }
                    barPct = Math.min(
                      100,
                      Math.max(4, (bp.avgCpu / Math.max(10, analytics.maxCpu)) * 100)
                    );
                  }

                  const blameFallback: BlameProcess = {
                    pid: bp.pid,
                    name: bp.name,
                    subtitle: bp.subtitle,
                    category: bp.category,
                    cpuPercent: bp.avgCpu,
                    gpuPercent: bp.avgGpu,
                    memoryBytes: bp.avgRamBytes,
                    diskBytesPerSec: bp.avgDiskBytes,
                    netRxBytesPerSec: bp.avgNetRxBytes,
                    netTxBytesPerSec: bp.avgNetTxBytes,
                    netConnections: bp.maxNetConns,
                    netListeningPorts: bp.maxNetPorts,
                  };

                  return (
                    <button
                      key={bp.key}
                      onClick={() => onInspectPid(bp.pid, blameFallback)}
                      className="h-[56px] shrink-0 flex flex-col justify-between px-2.5 py-2 rounded-xl border text-left hover:bg-[var(--bg-surface-hover)] cursor-pointer transition-colors"
                      style={{
                        backgroundColor: "var(--bg-subtle)",
                        borderColor: "var(--border-subtle)",
                      }}
                    >
                      <div className="flex items-center justify-between gap-2 w-full min-w-0">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: cat.color }}
                          />
                          <div className="min-w-0 leading-tight">
                            <div className="text-xs font-semibold truncate">
                              {bp.name}
                            </div>
                            <div
                              className="text-[10px] truncate mt-0.5"
                              style={{ color: "var(--text-muted)" }}
                            >
                              PID {bp.pid}
                              {bp.subtitle ? ` • ${bp.subtitle}` : ""}
                            </div>
                          </div>
                        </div>

                        <div className="h-[30px] flex flex-col justify-center items-end shrink-0 tabular-nums leading-tight">
                          <div
                            className="text-xs font-bold whitespace-nowrap"
                            style={{ color: metricConfig.color }}
                          >
                            {primaryVal}
                          </div>
                          {secondaryVal && (
                            <div
                              className="text-[10px] whitespace-nowrap mt-0.5"
                              style={{ color: "var(--text-muted)" }}
                            >
                              {secondaryVal}
                            </div>
                          )}
                        </div>
                      </div>

                      <div
                        className="h-1 w-full rounded-full overflow-hidden shrink-0"
                        style={{ backgroundColor: "var(--bg-surface-solid)" }}
                      >
                        <div
                          className="h-full w-full rounded-full origin-left transition-transform duration-300 ease-out"
                          style={{
                            transform: `scaleX(${Math.min(1, Math.max(0.02, barPct / 100))})`,
                            backgroundColor: metricConfig.color,
                          }}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Residual CPU note — ALWAYS rendered on CPU tab with fixed height so hover NEVER jumps */}
            {metric === "cpu" && (
              <div
                className={`h-[34px] shrink-0 px-2.5 rounded-xl border text-[11px] flex items-center justify-between gap-2 transition-opacity ${
                  analytics.avgUnaccounted >= 4 || analytics.maxUnaccounted >= 12
                    ? "opacity-100"
                    : "opacity-55"
                }`}
                style={{
                  backgroundColor: "var(--bg-subtle)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-secondary)",
                }}
                title={t("perf.cpu.residualTooltip")}
              >
                <span className="flex items-center gap-1.5 min-w-0">
                  <Info className="w-3.5 h-3.5 shrink-0 opacity-70" />
                  <span className="truncate">{t("perf.cpu.residualLabel")}</span>
                </span>
                <span className="font-semibold tabular-nums shrink-0 whitespace-nowrap">
                  {isRangeMode
                    ? `${t("perf.avgPrefix")} ${analytics.avgUnaccounted.toFixed(1)}% · Peak ${analytics.maxUnaccounted.toFixed(0)}%`
                    : `${analytics.avgUnaccounted.toFixed(1)}%`}
                </span>
              </div>
            )}
              </>
            )}
          </div>
        </div>
      </div>
      </div>

      {/* Hardware Deep-Dive Grid — Context-aware for GPU & Disk (Task-Manager style) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 shrink-0">
        {metric === "gpu" ? (
          <>
            {/* GPU Engines (3D, Copy, Video Encode, Video Decode) & Memory Breakdown */}
            <div className="fluent-card p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-sm font-semibold truncate">
                  {t("perf.gpu.enginesAndMem")}
                </h4>
                <span
                  className="text-xs font-semibold tabular-nums shrink-0"
                  style={{ color: "var(--accent-gpu)" }}
                >
                  {snapshot.gpu.name}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                {gpuBottomSlots.map((slotKey, idx) => {
                  const slotLabel = gpuSeriesLabel(slotKey);
                  const val = getLiveGpuSeriesVal(slotKey) ?? 0;
                  const series = gpuEngineSeries[slotKey];
                  return (
                    <button
                      type="button"
                      key={slotKey}
                      onClick={() => handleSwapGpuSeries(idx)}
                      className="group p-2.5 rounded-xl border flex flex-col gap-1.5 text-left cursor-pointer fluent-card-interactive hover:bg-[var(--bg-surface-hover)] hover:border-[var(--accent-gpu)]"
                      style={{
                        backgroundColor: "var(--bg-subtle)",
                        borderColor: "var(--border-subtle)",
                      }}
                      title={t("perf.gpu.swapTooltip", { label: slotLabel })}
                    >
                      <div className="flex items-center justify-between text-[11px] tabular-nums w-full gap-1">
                        <span
                          className="font-medium flex items-center gap-1 truncate"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          <span className="truncate">{slotLabel}</span>
                          <ArrowUpDown
                            className="w-3 h-3 opacity-0 group-hover:opacity-80 transition-opacity shrink-0"
                            style={{ color: "var(--accent-gpu)" }}
                          />
                        </span>
                        <span
                          className="font-bold shrink-0"
                          style={{ color: "var(--accent-gpu)" }}
                        >
                          {val.toFixed(0)}%
                        </span>
                      </div>
                      <Sparkline
                        data={series}
                        color="var(--accent-gpu)"
                        width={220}
                        height={36}
                        maxValue={100}
                        className="w-full block"
                      />
                    </button>
                  );
                })}
              </div>

              {/* Dedicated, Shared & Combined GPU Memory */}
              <div className="flex flex-col gap-2 pt-1">
                {(() => {
                  const dedUsed = snapshot.gpu.vramUsedBytes;
                  const dedTot = snapshot.gpu.vramTotalBytes;
                  const dedPct = dedTot > 0 ? (dedUsed / dedTot) * 100 : 0;
                  const shUsed = snapshot.gpu.sharedUsedBytes ?? 0;
                  const shTot = snapshot.gpu.sharedTotalBytes ?? 0;
                  const shPct = shTot > 0 ? (shUsed / shTot) * 100 : 0;
                  const allUsed = dedUsed + shUsed;
                  const allTot = dedTot + shTot;

                  return (
                    <>
                      <div>
                        <div className="flex items-center justify-between text-[11px] tabular-nums mb-1">
                          <span style={{ color: "var(--text-muted)" }}>
                            {t("perf.gpu.dedicatedMem")}
                          </span>
                          <span className="font-semibold">
                            {formatBytes(dedUsed)} / {formatBytes(dedTot)}
                          </span>
                        </div>
                        <div
                          className="h-2 w-full rounded-full overflow-hidden"
                          style={{ backgroundColor: "var(--bg-surface-solid)" }}
                        >
                          <div
                            className="h-full w-full rounded-full origin-left transition-transform duration-300"
                            style={{
                              transform: `scaleX(${Math.min(1, Math.max(0.01, dedPct / 100))})`,
                              backgroundColor: "var(--accent-gpu)",
                            }}
                          />
                        </div>
                      </div>

                      {shTot > 0 && (
                        <div>
                          <div className="flex items-center justify-between text-[11px] tabular-nums mb-1">
                            <span style={{ color: "var(--text-muted)" }}>
                              {t("perf.gpu.sharedMem")}
                            </span>
                            <span className="font-semibold">
                              {formatBytes(shUsed)} / {formatBytes(shTot)}
                            </span>
                          </div>
                          <div
                            className="h-2 w-full rounded-full overflow-hidden"
                            style={{
                              backgroundColor: "var(--bg-surface-solid)",
                            }}
                          >
                            <div
                              className="h-full w-full rounded-full origin-left transition-transform duration-300 opacity-75"
                              style={{
                                transform: `scaleX(${Math.min(1, Math.max(0.01, shPct / 100))})`,
                                backgroundColor: "var(--accent-ram)",
                              }}
                            />
                          </div>
                        </div>
                      )}

                      {allTot > 0 && (
                        <div
                          className="flex items-center justify-between text-[11px] tabular-nums pt-1 border-t"
                          style={{
                            borderColor: "var(--border-subtle)",
                            color: "var(--text-secondary)",
                          }}
                        >
                          <span>{t("perf.gpu.totalMem")}</span>
                          <span className="font-semibold">
                            {formatBytes(allUsed)} / {formatBytes(allTot)}
                          </span>
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>

            {/* Right Card on GPU Tab: GPU Details, Clocks, Fan & Driver Info */}
            <div className="fluent-card p-4 flex flex-col gap-3">
              <h4 className="text-sm font-semibold">
                {t("perf.gpu.sensorsAndDriver")}
              </h4>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs tabular-nums">
                <div
                  className="p-2.5 rounded-xl border min-w-0"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[10px] truncate"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.gpu.temp")}
                  </div>
                  <div className="text-sm font-bold mt-0.5 flex items-center gap-1 text-emerald-500 whitespace-nowrap">
                    <Thermometer className="w-3.5 h-3.5 shrink-0" />
                    {snapshot.gpu.temperatureC != null
                      ? `${snapshot.gpu.temperatureC.toFixed(0)} °C`
                      : "–"}
                  </div>
                </div>

                <div
                  className="p-2.5 rounded-xl border min-w-0"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[10px] truncate"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.gpu.power")}
                  </div>
                  <div className="text-sm font-bold mt-0.5 flex items-center gap-1 text-amber-500 whitespace-nowrap">
                    <Zap className="w-3.5 h-3.5 shrink-0" />
                    {snapshot.gpu.powerWatts != null
                      ? `${snapshot.gpu.powerWatts.toFixed(1)} W`
                      : "–"}
                  </div>
                  {snapshot.gpu.powerLimitWatts != null && (
                    <div
                      className="text-[10px] mt-0.5 whitespace-nowrap truncate"
                      style={{ color: "var(--text-muted)" }}
                    >
                      Limit {snapshot.gpu.powerLimitWatts.toFixed(0)} W
                    </div>
                  )}
                </div>

                <div
                  className="p-2.5 rounded-xl border min-w-0"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[10px] truncate"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.gpu.fan")}
                  </div>
                  <div className="text-sm font-bold mt-0.5 flex items-center gap-1 whitespace-nowrap">
                    <Fan className="w-3.5 h-3.5 text-sky-500 shrink-0" />
                    {snapshot.gpu.fanSpeedPercent != null
                      ? `${snapshot.gpu.fanSpeedPercent}%`
                      : "–"}
                  </div>
                </div>

                <div
                  className="p-2.5 rounded-xl border min-w-0"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[10px] truncate"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.gpu.clock")}
                  </div>
                  <div
                    className="text-sm font-bold mt-0.5 flex items-center gap-1 whitespace-nowrap"
                    style={{ color: "var(--accent-gpu)" }}
                  >
                    <Gauge className="w-3.5 h-3.5 shrink-0" />
                    {snapshot.gpu.clockMhz != null
                      ? `${snapshot.gpu.clockMhz} MHz`
                      : "–"}
                  </div>
                </div>

                <div
                  className="p-2.5 rounded-xl border min-w-0"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[10px] truncate"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.gpu.vramClock")}
                  </div>
                  <div className="text-sm font-bold mt-0.5 whitespace-nowrap">
                    {snapshot.gpu.memoryClockMhz != null
                      ? `${snapshot.gpu.memoryClockMhz} MHz`
                      : "–"}
                  </div>
                </div>

                <div
                  className="p-2.5 rounded-xl border min-w-0"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[10px] truncate"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.gpu.vendor")}
                  </div>
                  <div className="text-sm font-bold mt-0.5 truncate">
                    {snapshot.gpu.vendor}
                  </div>
                </div>
              </div>

              <div
                className="p-3 rounded-xl border text-xs flex flex-col gap-1.5 tabular-nums"
                style={{
                  backgroundColor: "var(--bg-subtle)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: "var(--text-muted)" }}>
                    {t("perf.gpu.driverVersion")}
                  </span>
                  <span className="font-semibold">
                    {snapshot.gpu.driverVersion ?? "–"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: "var(--text-muted)" }}>
                    {t("perf.gpu.driverDate")}
                  </span>
                  <span className="font-semibold">
                    {snapshot.gpu.driverDate ?? "–"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span style={{ color: "var(--text-muted)" }}>
                    {t("perf.gpu.pciLocation")}
                  </span>
                  <span className="font-semibold truncate">
                    {snapshot.gpu.pciLocation ?? "–"}
                  </span>
                </div>
              </div>
            </div>
          </>
        ) : metric === "disk" ? (
          <>
            {/* Disk Activity & Per-Drive Deep Dive (Windows Task Manager style) */}
            <div className="fluent-card p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-sm font-semibold">
                  {t("perf.disk.activityAndDrives", {
                    count: snapshot.disk.drives.length,
                  })}
                </h4>
                <span
                  className="text-xs font-semibold tabular-nums"
                  style={{ color: "var(--accent-disk)" }}
                >
                  {t("perf.disk.activeTimeShort", {
                    pct: (snapshot.disk.activePercent ?? 0).toFixed(0),
                  })}
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs tabular-nums">
                <div
                  className="p-2.5 rounded-xl border min-w-0"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[10px] truncate"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.disk.activeTime")}
                  </div>
                  <div
                    className="text-sm font-bold mt-0.5 whitespace-nowrap"
                    style={{ color: "var(--accent-disk)" }}
                  >
                    {(snapshot.disk.activePercent ?? 0).toFixed(0)}%
                  </div>
                </div>
                <div
                  className="p-2.5 rounded-xl border min-w-0"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[10px] truncate"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.disk.avgResponse")}
                  </div>
                  <div className="text-sm font-bold mt-0.5 whitespace-nowrap">
                    {(snapshot.disk.avgResponseMs ?? 0).toFixed(1)} ms
                  </div>
                </div>
                <div
                  className="p-2.5 rounded-xl border min-w-0"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[10px] truncate"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.disk.read")}
                  </div>
                  <div className="text-sm font-bold mt-0.5 text-emerald-500 whitespace-nowrap truncate">
                    {formatSpeed(snapshot.disk.readBytesPerSec)}
                  </div>
                </div>
                <div
                  className="p-2.5 rounded-xl border min-w-0"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[10px] truncate"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.disk.write")}
                  </div>
                  <div className="text-sm font-bold mt-0.5 text-amber-500 whitespace-nowrap truncate">
                    {formatSpeed(snapshot.disk.writeBytesPerSec)}
                  </div>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                {snapshot.disk.drives.map((d) => {
                  const typeLabel = d.busType
                    ? `${d.kind !== "Unknown" ? d.kind : t("perf.disk.driveFallback")} (${d.busType})`
                    : d.kind;
                  const actPct = d.activePercent ?? 0;
                  return (
                    <div
                      key={d.mountPoint}
                      className="p-3 rounded-xl border flex flex-col gap-2 text-xs tabular-nums"
                      style={{
                        backgroundColor: "var(--bg-subtle)",
                        borderColor: "var(--border-subtle)",
                      }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-semibold flex items-center gap-1.5 truncate">
                            <span>{d.mountPoint}</span>
                            {d.model && (
                              <span
                                className="font-medium truncate"
                                style={{ color: "var(--text-secondary)" }}
                                title={d.model}
                              >
                                {d.model}
                              </span>
                            )}
                            {d.isSystemDrive && (
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded font-semibold shrink-0"
                                style={{
                                  backgroundColor: "var(--accent-disk-soft)",
                                  color: "var(--accent-disk)",
                                }}
                              >
                                System
                              </span>
                            )}
                          </div>
                          <div
                            className="text-[10px] mt-0.5 truncate"
                            style={{ color: "var(--text-muted)" }}
                          >
                            {typeLabel} · {d.fileSystem} ·{" "}
                            {formatBytes(d.usedBytes)} /{" "}
                            {formatBytes(d.totalBytes)} (
                            {t("perf.disk.freeInline", {
                              avail: formatBytes(d.availableBytes),
                            })}
                            )
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div
                            className="text-xs font-bold whitespace-nowrap"
                            style={{ color: "var(--accent-disk)" }}
                          >
                            {t("perf.disk.activeInline", {
                              pct: actPct.toFixed(0),
                            })}
                          </div>
                          <div
                            className="text-[10px] whitespace-nowrap"
                            style={{ color: "var(--text-muted)" }}
                          >
                            {(d.avgResponseMs ?? 0).toFixed(1)} ms
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <div
                          className="h-1.5 flex-1 rounded-full overflow-hidden"
                          style={{ backgroundColor: "var(--bg-surface-solid)" }}
                        >
                          <div
                            className="h-full w-full rounded-full origin-left transition-transform duration-300"
                            style={{
                              transform: `scaleX(${Math.min(1, Math.max(0.02, actPct / 100))})`,
                              backgroundColor:
                                actPct > 85 ? "#ef4444" : "var(--accent-disk)",
                            }}
                          />
                        </div>
                        <span
                          className="text-[10px] shrink-0 whitespace-nowrap min-w-[148px] text-right"
                          style={{ color: "var(--text-muted)" }}
                        >
                          R {formatSpeed(d.readBytesPerSec ?? 0)} · W{" "}
                          {formatSpeed(d.writeBytesPerSec ?? 0)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Right Card on Disk Tab: Hardware & Sensoren */}
            <div className="fluent-card p-4 flex flex-col gap-3">
              <h4 className="text-sm font-semibold">{t("perf.hw.title")}</h4>
              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <div
                  className="p-3 rounded-xl border min-h-[96px] flex flex-col justify-between"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div>
                    <div
                      className="text-[11px] mb-1"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("perf.hw.cpu")}
                    </div>
                    <div
                      className="font-semibold truncate"
                      title={snapshot.cpu.brand}
                    >
                      {snapshot.cpu.brand}
                    </div>
                    <div
                      className="text-[11px] mt-1 tabular-nums truncate"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {t("perf.hw.cores", { cores: snapshot.cpu.physicalCores })}{" "}
                      / {snapshot.cpu.logicalCores} Threads ·{" "}
                      {(snapshot.cpu.frequencyMhz / 1000).toFixed(2)} GHz
                    </div>
                  </div>
                </div>
                <div
                  className="p-3 rounded-xl border min-h-[96px] flex flex-col justify-between"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div>
                    <div
                      className="text-[11px] mb-1"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("perf.hw.gpu")}
                    </div>
                    <div
                      className="font-semibold truncate"
                      title={snapshot.gpu.name}
                    >
                      {snapshot.gpu.name}
                    </div>
                  </div>
                  <div className="text-[11px] mt-1.5 min-h-[16px] flex items-center gap-2 tabular-nums">
                    {snapshot.gpu.temperatureC != null && (
                      <span className="inline-flex items-center gap-0.5 text-emerald-500 font-medium">
                        <Thermometer className="w-3 h-3" />
                        {snapshot.gpu.temperatureC.toFixed(0)}°C
                      </span>
                    )}
                    {snapshot.gpu.powerWatts != null && (
                      <span className="inline-flex items-center gap-0.5 text-amber-500 font-medium">
                        <Zap className="w-3 h-3" />
                        {snapshot.gpu.powerWatts.toFixed(1)}W
                      </span>
                    )}
                  </div>
                </div>
                <div
                  className="p-3 rounded-xl border min-h-[82px]"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[11px] mb-1"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.hw.ram")}
                  </div>
                  <div className="font-semibold tabular-nums">
                    {formatBytes(snapshot.memory.usedBytes)} /{" "}
                    {formatBytes(snapshot.memory.totalBytes)}
                  </div>
                  <div
                    className="text-[11px] mt-1 tabular-nums"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Swap: {formatBytes(snapshot.memory.swapUsedBytes)}
                  </div>
                </div>
                <div
                  className="p-3 rounded-xl border min-h-[82px]"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[11px] mb-1"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.hw.os")}
                  </div>
                  <div className="font-semibold truncate">
                    {snapshot.system.osName}
                  </div>
                  <div
                    className="text-[11px] mt-1 truncate"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Host: {snapshot.system.hostname}
                  </div>
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="fluent-card p-4">
              <div className="flex items-center justify-between gap-2 mb-3">
                <h4 className="text-sm font-semibold truncate">
                  {t("perf.hw.logicalCores", {
                    count: snapshot.cpu.logicalCores,
                  })}
                </h4>
                <div
                  className="text-xs tabular-nums flex items-center gap-2.5 shrink-0 whitespace-nowrap"
                  style={{ color: "var(--text-muted)" }}
                  title={
                    snapshot.cpu.baseFrequencyMhz &&
                    snapshot.cpu.baseFrequencyMhz > 0
                      ? t("perf.hw.effectiveClockTooltip", {
                          ghz: (snapshot.cpu.baseFrequencyMhz / 1000).toFixed(2),
                        })
                      : undefined
                  }
                >
                  <span
                    className="font-semibold"
                    style={{ color: "var(--accent-cpu)" }}
                  >
                    {(snapshot.cpu.frequencyMhz / 1000).toFixed(2)} GHz
                  </span>
                  {snapshot.cpu.baseFrequencyMhz != null &&
                    snapshot.cpu.baseFrequencyMhz > 0 && (
                      <span className="text-[11px] opacity-75">
                        {t("perf.hw.baseClockShort", {
                          ghz: (snapshot.cpu.baseFrequencyMhz / 1000).toFixed(2),
                        })}
                      </span>
                    )}
                </div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {snapshot.cpu.perCore.map((val, idx) => {
                  const coreMhz = snapshot.cpu.perCoreFrequencyMhz?.[idx];
                  const coreName = t("perf.hw.coreLabel", { idx });
                  return (
                    <div
                      key={idx}
                      className="p-2 rounded-xl border"
                      style={{
                        backgroundColor: "var(--bg-subtle)",
                        borderColor: "var(--border-subtle)",
                      }}
                      title={
                        coreMhz
                          ? `${coreName}: ${val.toFixed(0)}% • ${(coreMhz / 1000).toFixed(2)} GHz`
                          : `${coreName}: ${val.toFixed(0)}%`
                      }
                    >
                      <div className="flex items-center justify-between text-[11px] tabular-nums mb-1 gap-1 whitespace-nowrap">
                        <span className="truncate" style={{ color: "var(--text-muted)" }}>
                          {coreName}
                        </span>
                        <span className="flex items-center gap-1.5 shrink-0">
                          {coreMhz != null && coreMhz > 0 && (
                            <span
                              className="text-[10px]"
                              style={{ color: "var(--text-muted)" }}
                            >
                              {(coreMhz / 1000).toFixed(1)}G
                            </span>
                          )}
                          <span className="font-semibold w-7 text-right">
                            {val.toFixed(0)}%
                          </span>
                        </span>
                      </div>
                      <div
                        className="h-1.5 rounded-full overflow-hidden"
                        style={{ backgroundColor: "var(--bg-surface-solid)" }}
                      >
                        <div
                          className="h-full w-full rounded-full origin-left transition-transform duration-300"
                          style={{
                            transform: `scaleX(${Math.min(1, Math.max(0.03, val / 100))})`,
                            backgroundColor:
                              val > 80
                                ? "#ef4444"
                                : val > 55
                                  ? "#f97316"
                                  : "var(--accent-cpu)",
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="fluent-card p-4 flex flex-col gap-3">
              <h4 className="text-sm font-semibold">{t("perf.hw.title")}</h4>
              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <div
                  className="p-3 rounded-xl border min-h-[96px] flex flex-col justify-between"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                  title={
                    snapshot.cpu.sensorSource
                      ? t("perf.hw.cpuSensorsVia", {
                          src: snapshot.cpu.sensorSource,
                        })
                      : t("perf.hw.cpuSensorsFallback")
                  }
                >
                  <div>
                    <div
                      className="text-[11px] mb-1"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("perf.hw.cpu")}
                    </div>
                    <div
                      className="font-semibold truncate"
                      title={snapshot.cpu.brand}
                    >
                      {snapshot.cpu.brand}
                    </div>
                    <div
                      className="text-[11px] mt-1 tabular-nums truncate"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {t("perf.hw.cores", { cores: snapshot.cpu.physicalCores })}{" "}
                      / {snapshot.cpu.logicalCores} Threads ·{" "}
                      <span
                        className="font-medium"
                        style={{ color: "var(--accent-cpu)" }}
                      >
                        {(snapshot.cpu.frequencyMhz / 1000).toFixed(2)} GHz
                      </span>
                    </div>
                  </div>
                  <div
                    className="text-[11px] mt-1.5 flex items-center gap-2 tabular-nums min-h-[16px]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {snapshot.cpu.temperatureC != null && (
                      <span
                        className={`inline-flex items-center gap-0.5 font-medium ${
                          snapshot.cpu.temperatureC >= 85
                            ? "text-red-500"
                            : snapshot.cpu.temperatureC >= 70
                              ? "text-amber-500"
                              : "text-emerald-500"
                        }`}
                      >
                        <Thermometer className="w-3 h-3" />
                        {snapshot.cpu.temperatureC.toFixed(0)}°C
                      </span>
                    )}
                    {snapshot.cpu.powerWatts != null && (
                      <span className="inline-flex items-center gap-0.5 text-amber-500 font-medium">
                        <Zap className="w-3 h-3" />
                        {snapshot.cpu.powerWatts.toFixed(1)}W
                      </span>
                    )}
                    {snapshot.cpu.temperatureC == null &&
                      snapshot.cpu.powerWatts == null && (
                        <span
                          className="text-[10px] truncate"
                          style={{ color: "var(--text-muted)" }}
                        >
                          {t("perf.hw.baseClockShort", {
                            ghz: (
                              (snapshot.cpu.baseFrequencyMhz ??
                                snapshot.cpu.frequencyMhz) / 1000
                            ).toFixed(2),
                          })}
                        </span>
                      )}
                  </div>
                </div>

                <div
                  className="p-3 rounded-xl border min-h-[96px] flex flex-col justify-between"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div>
                    <div
                      className="text-[11px] mb-1"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {t("perf.hw.gpu")}
                    </div>
                    <div
                      className="font-semibold truncate"
                      title={snapshot.gpu.name}
                    >
                      {snapshot.gpu.name}
                    </div>
                    <div
                      className="text-[11px] mt-1 tabular-nums truncate"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      3D {(snapshot.gpu.engine3dPercent ?? 0).toFixed(0)}% ·
                      VRAM {formatBytes(snapshot.gpu.vramUsedBytes)}
                    </div>
                  </div>
                  <div
                    className="text-[11px] mt-1.5 flex items-center gap-2 tabular-nums min-h-[16px]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {snapshot.gpu.temperatureC != null && (
                      <span className="inline-flex items-center gap-0.5 text-emerald-500 font-medium">
                        <Thermometer className="w-3 h-3" />
                        {snapshot.gpu.temperatureC.toFixed(0)}°C
                      </span>
                    )}
                    {snapshot.gpu.powerWatts != null && (
                      <span className="inline-flex items-center gap-0.5 text-amber-500 font-medium">
                        <Zap className="w-3 h-3" />
                        {snapshot.gpu.powerWatts.toFixed(1)}W
                      </span>
                    )}
                    {snapshot.gpu.clockMhz != null && (
                      <span
                        className="text-[10px]"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {snapshot.gpu.clockMhz} MHz
                      </span>
                    )}
                  </div>
                </div>

                <div
                  className="p-3 rounded-xl border min-h-[82px]"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[11px] mb-1"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.hw.ram")}
                  </div>
                  <div className="font-semibold tabular-nums">
                    {formatBytes(snapshot.memory.usedBytes)} /{" "}
                    {formatBytes(snapshot.memory.totalBytes)}
                  </div>
                  <div
                    className="text-[11px] mt-1 tabular-nums"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Swap: {formatBytes(snapshot.memory.swapUsedBytes)}
                  </div>
                </div>

                <div
                  className="p-3 rounded-xl border min-h-[82px]"
                  style={{
                    backgroundColor: "var(--bg-subtle)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div
                    className="text-[11px] mb-1"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {t("perf.hw.os")}
                  </div>
                  <div className="font-semibold truncate">
                    {snapshot.system.osName}
                  </div>
                  <div
                    className="text-[11px] mt-1 truncate"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    Host: {snapshot.system.hostname}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
});

PerformanceView.displayName = "PerformanceView";
