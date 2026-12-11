import { useEffect, useState } from "react";
import { api } from "../lib/tauri";
import { ResolvedTheme, ThemePreference } from "../types/telemetry";

const STORAGE_KEY = "spektr_theme_pref";
const LEGACY_STORAGE_KEY = "pulse_theme_pref";

function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined") return "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function useTheme() {
  const [preference, setPreference] = useState<ThemePreference>(() => {
    try {
      const saved = (localStorage.getItem(STORAGE_KEY) ??
        localStorage.getItem(LEGACY_STORAGE_KEY)) as ThemePreference | null;
      return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
    } catch {
      return "system";
    }
  });

  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(getSystemTheme);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (e: MediaQueryListEvent) => {
      setSystemTheme(e.matches ? "dark" : "light");
    };
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, []);

  const resolved: ResolvedTheme = preference === "system" ? systemTheme : preference;

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, preference);
    } catch {
      // ignore storage quota/privacy mode errors
    }
    document.documentElement.dataset.theme = resolved;
    api.window.setTheme(resolved).catch(() => {});
  }, [preference, resolved]);

  return { preference, resolved, setPreference };
}
