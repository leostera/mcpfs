import {
  DEFAULT_PUBLIC_DOMAIN,
  isPublicDomainHost,
  isReservedUsername,
  VALID_USERNAME_RE,
} from "../email-auth.js";
import { base64UrlDecode, base64UrlEncode } from "../secrets.js";
import { HttpError, isRecord, type SessionRequestMeta } from "../types.js";

export const SESSION_COOKIE_NAME = "mcpfs_session";
export const ACCOUNT_HINT_COOKIE_NAME = "mcpfs_account";
export const THEME_COOKIE_NAME = "mcpfs_theme";
export const WEB_HANDOFF_TTL_MS = 60_000;
export const WEB_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
export const WEB_SESSION_RENEW_THRESHOLD_MS = 15 * 24 * 60 * 60 * 1000;

const HANDOFF_PREFIX = "mcpfs_handoff_";
const HANDOFF_SECRET_BYTES = 32;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export interface ParsedWebHandoffToken {
  readonly userId: string;
  readonly fullToken: string;
}

export function generateWebHandoffToken(userId: string): string {
  const userPart = base64UrlEncode(encoder.encode(userId));
  const secretBytes = new Uint8Array(HANDOFF_SECRET_BYTES);
  crypto.getRandomValues(secretBytes);
  return `${HANDOFF_PREFIX}${userPart}.${base64UrlEncode(secretBytes)}`;
}

export function parseWebHandoffToken(token: string): ParsedWebHandoffToken | null {
  if (!token.startsWith(HANDOFF_PREFIX)) return null;
  const body = token.slice(HANDOFF_PREFIX.length);
  const dot = body.indexOf(".");
  if (dot <= 0 || dot === body.length - 1 || body.indexOf(".", dot + 1) !== -1) {
    return null;
  }
  const userPart = body.slice(0, dot);
  const secretPart = body.slice(dot + 1);
  if (!BASE64URL_RE.test(userPart) || !BASE64URL_RE.test(secretPart) || secretPart.length < 32) {
    return null;
  }
  try {
    const userBytes = base64UrlDecode(userPart);
    if (userBytes.length === 0) return null;
    const userId = decoder.decode(userBytes).trim();
    if (!userId) return null;
    return { userId, fullToken: token };
  } catch {
    return null;
  }
}

export function buildSessionCookie(
  token: string,
  isHttps: boolean,
  maxAgeSeconds = WEB_SESSION_TTL_SECONDS,
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${Math.max(0, Math.trunc(maxAgeSeconds))}`,
  ];
  if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function clearSessionCookie(isHttps: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

/**
 * Validate the non-secret `mcpfs_account` subdomain hint cookie strictly before
 * ever using it in a redirect Location header (prevents open-redirect / CRLF / host injection).
 */
export function parseAccountHintCookie(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const candidate = raw.trim();
  if (!VALID_USERNAME_RE.test(candidate) || isReservedUsername(candidate)) {
    return null;
  }
  return candidate;
}

export function buildAccountHintCookie(
  username: string,
  hostname: string,
  isHttps: boolean,
  maxAgeSeconds = WEB_SESSION_TTL_SECONDS,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): string | null {
  if (!isPublicDomainHost(hostname, publicDomain)) return null;
  const safeUser = parseAccountHintCookie(username);
  if (!safeUser) return null;
  const parts = [
    `${ACCOUNT_HINT_COOKIE_NAME}=${safeUser}`,
    `Domain=.${publicDomain}`,
    "Path=/",
    `Max-Age=${Math.max(0, Math.trunc(maxAgeSeconds))}`,
    "SameSite=Lax",
    "HttpOnly",
  ];
  if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function clearAccountHintCookie(
  hostname: string,
  isHttps: boolean,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): string | null {
  if (!isPublicDomainHost(hostname, publicDomain)) return null;
  const parts = [
    `${ACCOUNT_HINT_COOKIE_NAME}=`,
    `Domain=.${publicDomain}`,
    "Path=/",
    "Max-Age=0",
    "SameSite=Lax",
    "HttpOnly",
  ];
  if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function appendWebSessionCookies(
  headers: Headers,
  params: {
    readonly token: string;
    readonly username: string;
    readonly hostname: string;
    readonly isHttps: boolean;
    readonly maxAgeSeconds?: number;
    readonly publicDomain?: string;
  },
): void {
  headers.append("Set-Cookie", buildSessionCookie(params.token, params.isHttps, params.maxAgeSeconds));
  const hint = buildAccountHintCookie(
    params.username,
    params.hostname,
    params.isHttps,
    params.maxAgeSeconds,
    params.publicDomain,
  );
  if (hint) {
    headers.append("Set-Cookie", hint);
  }
}

export function parseThemeCookie(raw: string | null | undefined): "light" | "dark" | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "light" || trimmed === "dark") return trimmed;
  return null;
}

export function applyThemeCookieToHtml(html: string, rawThemeCookie: string | null | undefined): string {
  const theme = parseThemeCookie(rawThemeCookie);
  if (!theme) return html;
  return html.replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`);
}

export function appendClearWebSessionCookies(
  headers: Headers,
  params: {
    readonly hostname: string;
    readonly isHttps: boolean;
    readonly publicDomain?: string;
  },
): void {
  headers.append("Set-Cookie", clearSessionCookie(params.isHttps));
  const clearHint = clearAccountHintCookie(params.hostname, params.isHttps, params.publicDomain);
  if (clearHint) {
    headers.append("Set-Cookie", clearHint);
  }
}

/**
 * Same-origin CSRF guard for cookie-authenticated API mutations:
 * - Rejects whenever Origin is present and does not match the request origin.
 * - Requires X-Requested-With: mcpfs-web OR a matching Origin header on mutating methods.
 */
export function assertCookieCsrf(request: Request, url: URL): void {
  const origin = request.headers.get("Origin")?.trim();
  if (origin && origin !== url.origin) {
    throw new HttpError(403, "Cross-origin cookie request blocked (CSRF protection)");
  }
  if (!MUTATING_METHODS.has(request.method.toUpperCase())) return;
  const requestedWith = request.headers.get("X-Requested-With")?.trim();
  if (requestedWith === "mcpfs-web" || origin === url.origin) {
    return;
  }
  throw new HttpError(403, "Missing CSRF header (X-Requested-With: mcpfs-web or matching Origin)");
}

export function resolveAccountWebOrigin(
  origin: string,
  hostname: string,
  userId: string,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): string {
  const host = hostname.toLowerCase();
  const domain = publicDomain.toLowerCase();
  if (host === domain || host.endsWith(`.${domain}`)) {
    return `https://${userId}.${domain}`;
  }
  return origin;
}

export function buildWebHandoffUrl(
  origin: string,
  hostname: string,
  userId: string,
  handoffToken: string,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): string {
  const base = resolveAccountWebOrigin(origin, hostname, userId, publicDomain);
  return `${base}/auth/session?t=${encodeURIComponent(handoffToken)}`;
}

export function summarizeClientUserAgent(rawUa: string | null | undefined): string | undefined {
  if (!rawUa) return undefined;
  const cleaned = rawUa.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;

  const mcpfsCli = /mcpfs(?:-cli)?\/[\w.-]+/i.exec(cleaned);
  if (mcpfsCli) return mcpfsCli[0];
  if (/chatgpt|openai/i.test(cleaned)) return "ChatGPT";
  if (/claude/i.test(cleaned)) return "Claude";
  if (/cursor/i.test(cleaned)) return "Cursor";
  if (/codex/i.test(cleaned)) return "Codex";
  if (/grok/i.test(cleaned)) return "Grokbot";

  const browser = /Edg\//.test(cleaned)
    ? "Edge"
    : /Chrome\//.test(cleaned)
      ? "Chrome"
      : /Firefox\//.test(cleaned)
        ? "Firefox"
        : /Safari\//.test(cleaned) && !/Chrome\//.test(cleaned)
          ? "Safari"
          : null;
  const os = /Mac OS X|Macintosh/.test(cleaned)
    ? "macOS"
    : /iPhone|iPad/.test(cleaned)
      ? "iOS"
      : /Android/.test(cleaned)
        ? "Android"
        : /Windows/.test(cleaned)
          ? "Windows"
          : /Linux/.test(cleaned)
            ? "Linux"
            : null;
  if (os && browser) return `${os} · ${browser}`;
  if (browser) return browser;

  const curlMatch = /curl\/[\w.-]+/i.exec(cleaned);
  if (curlMatch) return curlMatch[0];
  return cleaned.length > 64 ? cleaned.slice(0, 64) : cleaned;
}

export function extractSessionRequestMeta(request: Request): SessionRequestMeta {
  const ip =
    request.headers.get("CF-Connecting-IP")?.trim() ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    undefined;
  const userAgent = summarizeClientUserAgent(request.headers.get("User-Agent"));
  let location: string | undefined;
  const cf: unknown = "cf" in request ? request.cf : undefined;
  if (isRecord(cf)) {
    const city = typeof cf.city === "string" ? cf.city.trim() : "";
    const country = typeof cf.country === "string" ? cf.country.trim() : "";
    if (city && country) location = `${city}, ${country}`;
    else if (country) location = country;
    else if (city) location = city;
  }
  return {
    ...(ip ? { ip } : {}),
    ...(location ? { location } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

export function sanitizeWebReturnTo(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 4096 ||
    trimmed.startsWith("//") ||
    /[\r\n\0\\]/.test(trimmed)
  ) {
    return null;
  }
  if (
    trimmed === "/mcp_servers" ||
    trimmed.startsWith("/mcp_servers/") ||
    trimmed.startsWith("/mcp_servers?") ||
    trimmed === "/oauth_apps" ||
    trimmed.startsWith("/oauth_apps/") ||
    trimmed.startsWith("/oauth_apps?") ||
    trimmed === "/agents" ||
    trimmed.startsWith("/agents/") ||
    trimmed.startsWith("/agents?") ||
    trimmed === "/skills" ||
    trimmed.startsWith("/skills/") ||
    trimmed.startsWith("/skills?") ||
    trimmed === "/workspaces" ||
    trimmed.startsWith("/workspaces/") ||
    trimmed.startsWith("/workspaces?") ||
    trimmed.startsWith("/w/") ||
    trimmed === "/access" ||
    trimmed.startsWith("/access?") ||
    trimmed === "/devices" ||
    trimmed.startsWith("/devices?") ||
    trimmed === "/activity" ||
    trimmed.startsWith("/activity/") ||
    trimmed.startsWith("/activity?") ||
    trimmed === "/settings" ||
    trimmed.startsWith("/settings?") ||
    trimmed === "/apps" ||
    trimmed.startsWith("/apps?")
  ) {
    return trimmed;
  }
  if (trimmed.startsWith("/oauth/authorize?")) {
    return trimmed;
  }
  return null;
}
