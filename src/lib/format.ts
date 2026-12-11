import { getCurrentLanguage } from "../i18n";
import { ProcessCategory, ResolvedLanguage } from "../types/telemetry";

export function formatBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.max(
    0,
    Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  );
  const val = bytes / Math.pow(1024, idx);
  return `${val.toFixed(idx === 0 ? 0 : decimals)} ${units[idx]}`;
}

export function formatSignedBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes === 0) return "0 B";
  const sign = bytes > 0 ? "+" : "-";
  return `${sign}${formatBytes(Math.abs(bytes), decimals)}`;
}

export function formatRamAxisGb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 GB";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb < 1) {
    const mb = bytes / (1024 * 1024);
    return `${Math.round(mb)} MB`;
  }
  if (gb >= 100 || Math.abs(gb - Math.round(gb)) < 0.05) {
    return `${Math.round(gb)} GB`;
  }
  return `${gb.toFixed(1)} GB`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec < 100) return "0 KB/s";
  if (bytesPerSec < 10 * 1024) {
    return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  }
  if (bytesPerSec < 1024 * 1024) {
    return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  }
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

/**
 * Escapes a CSV cell and neutralizes spreadsheet formula injection
 * (`=`, `+`, `-`, `@`, `\t`, `\r`) by prefixing a single quote.
 */
export function escapeCsvCell(value: string | number | null | undefined): string {
  const raw = value == null ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * Escapes pipe characters and newlines so untrusted text cannot break Markdown tables.
 */
export function escapeMdCell(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
}

export function formatDuration(
  seconds: number,
  lang: ResolvedLanguage = getCurrentLanguage()
): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "< 1m";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const dayUnit = lang === "de" ? "T" : "d";
  if (d > 0) return `${d}${dayUnit} ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function formatTimeShort(
  timestampMs: number,
  lang: ResolvedLanguage = getCurrentLanguage()
): string {
  return new Date(timestampMs).toLocaleTimeString(
    lang === "de" ? "de-DE" : "en-GB",
    {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }
  );
}

export interface CategoryMeta {
  label: string;
  color: string;
  softBg: string;
}

export const CATEGORY_META: Record<ProcessCategory, CategoryMeta> = {
  browser: {
    label: "Browser",
    color: "#0ea5e9",
    softBg: "rgba(14, 165, 233, 0.14)",
  },
  dev: {
    label: "Dev",
    color: "#8b5cf6",
    softBg: "rgba(139, 92, 246, 0.15)",
  },
  game: {
    label: "Game/3D",
    color: "#10b981",
    softBg: "rgba(16, 185, 129, 0.15)",
  },
  app: {
    label: "App",
    color: "#ec4899",
    softBg: "rgba(236, 72, 153, 0.14)",
  },
  system: {
    label: "System",
    color: "#64748b",
    softBg: "rgba(100, 116, 139, 0.15)",
  },
  background: {
    label: "Hintergrund",
    color: "#f59e0b",
    softBg: "rgba(245, 158, 11, 0.14)",
  },
};

export function getCategoryMeta(
  cat: string,
  lang: ResolvedLanguage = getCurrentLanguage()
): CategoryMeta {
  const base = CATEGORY_META[cat as ProcessCategory] ?? CATEGORY_META.background;
  if (lang === "en" && (cat === "background" || !(cat in CATEGORY_META))) {
    return { ...base, label: "Background" };
  }
  return base;
}

export function getProcessMonogram(name: string): string {
  const clean = name.replace(/\.exe$/i, "").trim();
  if (!clean) return "P";
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}
