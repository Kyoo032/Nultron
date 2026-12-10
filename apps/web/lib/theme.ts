export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "agentforge-theme";

export function getStoredTheme(): Theme | null {
  if (typeof window === "undefined") return null;
  const value = window.localStorage.getItem(THEME_STORAGE_KEY);
  return value === "light" || value === "dark" ? value : null;
}

export function resolveTheme(stored: Theme | null): Theme {
  if (stored) return stored;
  return "light";
}

export function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle("light", theme === "light");
  document.documentElement.classList.toggle("dark", theme === "dark");
  // The v3 design system also reads the theme as an attribute (`html[data-theme]`); both stay in step.
  document.documentElement.setAttribute("data-theme", theme);
}

export function setStoredTheme(theme: Theme) {
  window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  applyTheme(theme);
}
