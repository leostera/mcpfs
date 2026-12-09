export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "mcpfs_theme";
export const THEME_COOKIE_NAME = "mcpfs_theme";

const PUBLIC_DOMAIN = "mcpfs.xyz";
const THEME_COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

export function parseThemePreference(raw: unknown): ThemePreference {
  if (raw === "light" || raw === "dark" || raw === "system") {
    return raw;
  }
  return "system";
}

export function resolveTheme(
  preference: ThemePreference,
  systemPrefersDark: boolean,
): ResolvedTheme {
  if (preference === "light") return "light";
  if (preference === "dark") return "dark";
  return systemPrefersDark ? "dark" : "light";
}

export function buildThemeCookieString(
  preference: ThemePreference,
  hostname: string,
  isHttps: boolean,
): string {
  const host = hostname.toLowerCase();
  const domainPart =
    host === PUBLIC_DOMAIN || host.endsWith(`.${PUBLIC_DOMAIN}`)
      ? `; Domain=.${PUBLIC_DOMAIN}`
      : "";
  const securePart = isHttps ? "; Secure" : "";
  if (preference === "system") {
    return `${THEME_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax${domainPart}${securePart}`;
  }
  return `${THEME_COOKIE_NAME}=${preference}; Path=/; Max-Age=${THEME_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax${domainPart}${securePart}`;
}
