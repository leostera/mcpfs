import { useCallback, useSyncExternalStore } from "react";
import {
  buildThemeCookieString,
  parseThemePreference,
  resolveTheme,
  THEME_COOKIE_NAME,
  THEME_STORAGE_KEY,
  type ResolvedTheme,
  type ThemePreference,
} from "./theme-core";

export {
  buildThemeCookieString,
  parseThemePreference,
  resolveTheme,
  THEME_COOKIE_NAME,
  THEME_STORAGE_KEY,
  type ResolvedTheme,
  type ThemePreference,
};

interface ThemeSnapshot {
  readonly preference: ThemePreference;
  readonly resolved: ResolvedTheme;
}

const listeners = new Set<() => void>();
let initialized = false;
let currentSnapshot: ThemeSnapshot = { preference: "system", resolved: "light" };

function readSystemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function readStoredPreference(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    return parseThemePreference(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

function applyResolvedThemeToDom(resolved: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", resolved === "dark" ? "#09090b" : "#fafafa");
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function syncSnapshot(preference: ThemePreference): void {
  const resolved = resolveTheme(preference, readSystemPrefersDark());
  if (
    currentSnapshot.preference !== preference ||
    currentSnapshot.resolved !== resolved
  ) {
    currentSnapshot = { preference, resolved };
  }
  applyResolvedThemeToDom(resolved);
  notifyListeners();
}

export function initTheme(): void {
  if (typeof window === "undefined") return;
  const pref = readStoredPreference();
  syncSnapshot(pref);

  if (initialized) return;
  initialized = true;

  if (typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onSystemChange = () => {
      syncSnapshot(currentSnapshot.preference);
    };
    mq.addEventListener("change", onSystemChange);
  }

  window.addEventListener("storage", (ev) => {
    if (ev.key !== THEME_STORAGE_KEY) return;
    syncSnapshot(parseThemePreference(ev.newValue));
  });
}

export function setThemePreference(preference: ThemePreference): void {
  if (typeof window !== "undefined") {
    try {
      if (preference === "system") {
        window.localStorage.removeItem(THEME_STORAGE_KEY);
      } else {
        window.localStorage.setItem(THEME_STORAGE_KEY, preference);
      }
    } catch {
      // Ignore storage quota/privacy-mode errors.
    }
    try {
      document.cookie = buildThemeCookieString(
        preference,
        window.location.hostname,
        window.location.protocol === "https:",
      );
    } catch {
      // Ignore cookie write errors in restricted contexts.
    }
  }
  syncSnapshot(preference);
}

function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getThemeSnapshot(): ThemeSnapshot {
  if (!initialized && typeof window !== "undefined") {
    initTheme();
  }
  return currentSnapshot;
}

export function useThemePreference(): {
  readonly preference: ThemePreference;
  readonly resolved: ResolvedTheme;
  readonly setPreference: (next: ThemePreference) => void;
} {
  const snap = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot);
  const setPreference = useCallback((next: ThemePreference) => {
    setThemePreference(next);
  }, []);
  return {
    preference: snap.preference,
    resolved: snap.resolved,
    setPreference,
  };
}
