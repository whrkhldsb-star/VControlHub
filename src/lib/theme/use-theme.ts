/**
 * Theme management — app-wide dark/light mode with localStorage + cookie persistence.
 */
"use client";

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type Theme = "dark" | "light";

const STORAGE_KEY = "vps-theme";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

interface ThemeContextValue {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function isTheme(value: string | null | undefined): value is Theme {
  return value === "dark" || value === "light";
}

function persistTheme(theme: Theme) {
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Ignore storage failures (private mode, disabled storage, etc.).
  }
  const secure = window.location.protocol === "https:" ? "; secure" : "";
  document.cookie = `${STORAGE_KEY}=${theme}; path=/; max-age=${COOKIE_MAX_AGE}; samesite=lax${secure}`;
}

function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle("light", theme === "light");
  document.documentElement.dataset.theme = theme;
}

export function ThemeProvider({
  children,
  initialTheme = "dark",
}: {
  children: ReactNode;
  initialTheme?: Theme;
}) {
  const [theme, setThemeState] = useState<Theme>(initialTheme);

  useEffect(() => {
    let nextTheme: Theme = initialTheme;
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (isTheme(stored)) nextTheme = stored;
    } catch {
      // Keep initial theme from the server/cookie.
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the stored theme is known in the browser only
    setThemeState(nextTheme);
    applyTheme(nextTheme);
  }, [initialTheme]);

  const setTheme = useCallback((nextTheme: Theme) => {
    setThemeState(nextTheme);
    applyTheme(nextTheme);
    persistTheme(nextTheme);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState((current) => {
      const nextTheme = current === "dark" ? "light" : "dark";
      applyTheme(nextTheme);
      persistTheme(nextTheme);
      return nextTheme;
    });
  }, []);

  const value = useMemo(
    () => ({ theme, setTheme, toggleTheme }),
    [theme, setTheme, toggleTheme],
  );

  return createElement(ThemeContext.Provider, { value }, children);
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useTheme must be used within ThemeProvider");
  }
  return context;
}

/**
 * Theme controls for chrome that may render outside ThemeProvider (isolated
 * component tests, standalone previews): falls back to toggling the document
 * class directly.
 */
const FALLBACK_THEME: ThemeContextValue = {
  theme: "dark",
  setTheme: (theme) => {
    applyTheme(theme);
    persistTheme(theme);
  },
  toggleTheme: () => {
    const next: Theme = document.documentElement.classList.contains("light") ? "dark" : "light";
    applyTheme(next);
    persistTheme(next);
  },
};

export function useOptionalTheme(): ThemeContextValue {
  return useContext(ThemeContext) ?? FALLBACK_THEME;
}
