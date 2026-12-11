import { base64UrlDecode, base64UrlEncode, sha256Hex } from "./secrets.js";
import {
  AuthCodeSchema,
  AuthCompleteBodySchema,
  AuthStartBodySchema,
  HttpError,
  isRecord,
  parseOptionalAllowedServers,
} from "./types.js";

export const AUTH_CODE_TTL_SECONDS = 600;
export const AUTH_CODE_TTL_MS = AUTH_CODE_TTL_SECONDS * 1000;
export const CLAIM_TOKEN_TTL_MS = 600_000;
export const MAX_VERIFY_ATTEMPTS = 5;
export const SEND_COOLDOWN_MS = 30_000;
export const DEFAULT_PUBLIC_DOMAIN = "mcpfs.xyz";
export const DEFAULT_EMAIL_FROM = "login@mcpfs.xyz";

export const VALID_USERNAME_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
export const VALID_CODE_RE = /^\d{6}$/;

const SHARED_PUBLIC_SUBDOMAINS = new Set(["api", "www"]);
const RESERVED_USERNAMES = new Set([
  "api",
  "www",
  "auth",
  "app",
  "admin",
  "mail",
  "login",
  "status",
  "docs",
  "cdn",
  "static",
]);

const EMAIL_LOCAL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOOPBACK_CALLBACK_RAW_RE = /^http:\/\/(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})(\/.*)?$/i;
const SAFE_CALLBACK_PATH_RE = /^\/[A-Za-z0-9._/-]*$/;

export interface AuthStartInput {
  readonly email: string;
  readonly username?: string;
  readonly callbackUrl?: string;
  readonly state?: string;
  readonly web?: boolean;
  readonly returnTo?: string;
}

export type AuthCompleteInput =
  | {
      readonly step: "verify_code";
      readonly email: string;
      readonly code: string;
      readonly deviceName: string;
      readonly allowedServers?: readonly string[];
      readonly web?: boolean;
      readonly returnTo?: string;
    }
  | {
      readonly step: "claim_username";
      readonly claimToken: string;
      readonly username: string;
      readonly deviceName: string;
      readonly allowedServers?: readonly string[];
      readonly web?: boolean;
      readonly returnTo?: string;
    };

export interface AuthEmailMessage {
  readonly from: { readonly email: string; readonly name: string };
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export interface EmailSender {
  send(message: AuthEmailMessage): Promise<unknown>;
}

/**
 * Parse and normalize an email address (trimmed + lowercase).
 * Rejects control characters, whitespace, malformed local parts, and invalid domains.
 */
export function parseNormalizedEmail(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new HttpError(400, "Field 'email' must be a string");
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized.length < 3 ||
    normalized.length > 254 ||
    /[\s\r\n\0]/.test(normalized)
  ) {
    throw new HttpError(400, "Invalid email address");
  }

  const atIdx = normalized.indexOf("@");
  if (atIdx <= 0 || atIdx !== normalized.lastIndexOf("@")) {
    throw new HttpError(400, "Invalid email address");
  }

  const local = normalized.slice(0, atIdx);
  const domain = normalized.slice(atIdx + 1);
  if (
    local.length === 0 ||
    local.length > 64 ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..") ||
    !EMAIL_LOCAL_RE.test(local)
  ) {
    throw new HttpError(400, "Invalid email address");
  }

  if (domain.length < 3 || domain.length > 253 || !domain.includes(".")) {
    throw new HttpError(400, "Invalid email address");
  }
  const labels = domain.split(".");
  if (labels.some((label) => !EMAIL_DOMAIN_LABEL_RE.test(label))) {
    throw new HttpError(400, "Invalid email address");
  }
  const tld = labels[labels.length - 1] ?? "";
  if (tld.length < 2) {
    throw new HttpError(400, "Invalid email address");
  }

  return normalized;
}

/**
 * Parse and validate a public username (`/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/`).
 */
export function isReservedUsername(username: string): boolean {
  return RESERVED_USERNAMES.has(username.toLowerCase());
}

export function parseUsername(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new HttpError(400, "Field 'username' must be a string");
  }
  if (!VALID_USERNAME_RE.test(raw)) {
    throw new HttpError(
      400,
      "Invalid username: must be 3-32 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
    );
  }
  if (RESERVED_USERNAMES.has(raw)) {
    throw new HttpError(400, `Username "${raw}" is reserved`);
  }
  return raw;
}

export function resolvePublicDomain(raw?: string | null): string {
  const cleaned = raw?.trim().replace(/\.+$/, "").toLowerCase();
  return cleaned && cleaned.length > 0 ? cleaned : DEFAULT_PUBLIC_DOMAIN;
}

export function isPublicDomainHost(
  hostname: string,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): boolean {
  const lower = hostname.toLowerCase();
  const domain = publicDomain.toLowerCase();
  return lower === domain || lower.endsWith(`.${domain}`);
}

/**
 * Compute the user-facing account URL returned on sign-in completion.
 * On `mcpfs.xyz` or `*.mcpfs.xyz`, returns `https://<username>.mcpfs.xyz`;
 * on loopback / local dev, returns `<origin>/u/<username>`.
 */
export function resolveAccountUrl(
  url: URL,
  username: string,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): string {
  if (isPublicDomainHost(url.hostname, publicDomain)) {
    return `https://${username}.${publicDomain}`;
  }
  return `${url.origin}/u/${username}`;
}

/**
 * Extract the tenant username from `<sub>.mcpfs.xyz`.
 * Returns `null` on apex `mcpfs.xyz`, shared hosts (`api.mcpfs.xyz`, `www.mcpfs.xyz`),
 * or non-public hosts (e.g. loopback local dev). Throws 403 on nested multi-label subdomains.
 */
export function extractTenantSubdomain(
  hostname: string,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): string | null {
  const lower = hostname.toLowerCase();
  const suffix = `.${publicDomain.toLowerCase()}`;
  if (!lower.endsWith(suffix)) {
    return null;
  }
  const sub = lower.slice(0, -suffix.length);
  if (sub.length === 0 || sub.includes(".")) {
    throw new HttpError(403, "Forbidden: invalid tenant subdomain");
  }
  if (SHARED_PUBLIC_SUBDOMAINS.has(sub)) {
    return null;
  }
  return sub;
}

/**
 * Parse a 6-digit numeric sign-in code.
 */
export function parseAuthCode(raw: unknown): string {
  const checked = AuthCodeSchema.safeParse(raw);
  if (!checked.success) {
    throw new HttpError(400, "Field 'code' must be a 6-digit numeric string");
  }
  return checked.data;
}

/**
 * Parse an optional OAuth-like CSRF `state` string.
 */
export function parseAuthState(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new HttpError(400, "Field 'state' must be a string");
  }
  if (raw.length === 0) {
    return undefined;
  }
  if (raw.length > 256 || /[\r\n\0]/.test(raw)) {
    throw new HttpError(400, "Field 'state' must be 1..256 printable characters");
  }
  return raw;
}

/**
 * Strictly validate a loopback-only callback URL to prevent open redirects.
 *
 * Security invariants:
 * - Scheme MUST be `http:` (never `https:`, `javascript:`, `data:`, etc.).
 * - Hostname MUST be strictly `127.0.0.1` or `localhost` (never arbitrary hosts,
 *   subdomains like `localhost.evil.com`, or non-loopback IPs).
 * - Explicit numeric port in `1..65535` is required.
 * - Userinfo (`user@`), backslashes (`\`, `%5c`), query strings, fragments,
 *   double slashes (`//`), and path traversal (`..`, `%2e`, `%2f`) are rejected.
 * - Reconstructs the canonical URL from validated components so parser
 *   differentials cannot smuggle redirects.
 */
export function parseLoopbackCallbackUrl(
  raw: unknown,
  opts: { readonly requireCallbackPath?: boolean } = {},
): string {
  if (typeof raw !== "string") {
    throw new HttpError(400, "Callback URL must be a string");
  }
  if (
    raw.length === 0 ||
    raw.length > 2048 ||
    /[\s\r\n\0\\@]/.test(raw) ||
    /%5c|%2e|%2f/i.test(raw)
  ) {
    throw new HttpError(400, "Invalid loopback callback URL");
  }

  const rawMatch = LOOPBACK_CALLBACK_RAW_RE.exec(raw);
  if (!rawMatch) {
    throw new HttpError(
      400,
      "Callback URL must use http://127.0.0.1:<port>/... or http://localhost:<port>/...",
    );
  }

  const host = (rawMatch[1] ?? "").toLowerCase();
  const portNum = Number.parseInt(rawMatch[2] ?? "", 10);
  const rawPath = rawMatch[3] ?? "";

  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new HttpError(400, "Callback URL port must be between 1 and 65535");
  }

  if (
    !rawPath.startsWith("/") ||
    rawPath.includes("//") ||
    rawPath.includes("..") ||
    !SAFE_CALLBACK_PATH_RE.test(rawPath)
  ) {
    throw new HttpError(400, "Callback URL has an invalid path");
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, "Invalid loopback callback URL");
  }

  if (
    parsed.protocol !== "http:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") ||
    parsed.hostname !== host ||
    parsed.pathname !== rawPath
  ) {
    throw new HttpError(400, "Invalid loopback callback URL");
  }

  if (opts.requireCallbackPath && parsed.pathname !== "/callback") {
    throw new HttpError(
      400,
      "Callback URL must be http://127.0.0.1:<port>/callback or http://localhost:<port>/callback",
    );
  }

  return `http://${host}:${portNum}${rawPath}`;
}

export function parseAuthStartInput(rawBody: unknown): AuthStartInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = AuthStartBodySchema.safeParse(rawBody);
  if (!checked.success) {
    const field = checked.error.issues[0]?.path[0];
    if (field === "email") throw new HttpError(400, "Field 'email' must be a string");
    if (field === "callbackUrl") throw new HttpError(400, "Callback URL must be a string");
    if (field === "state") throw new HttpError(400, "Field 'state' must be a string");
    throw new HttpError(400, "Invalid auth start payload");
  }
  const email = parseNormalizedEmail(checked.data.email);
  const rawUsername =
    typeof checked.data.username === "string" ? checked.data.username.trim().toLowerCase() : "";
  const username = rawUsername.length > 0 ? parseUsername(rawUsername) : undefined;
  const callbackUrl =
    checked.data.callbackUrl !== undefined
      ? parseLoopbackCallbackUrl(checked.data.callbackUrl, { requireCallbackPath: true })
      : undefined;
  const state = parseAuthState(checked.data.state);
  const web = checked.data.web === true;
  const returnTo = checked.data.returnTo?.trim() || undefined;

  return {
    email,
    ...(username !== undefined ? { username } : {}),
    ...(callbackUrl !== undefined ? { callbackUrl } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(web ? { web: true } : {}),
    ...(returnTo ? { returnTo } : {}),
  };
}

export function parseAuthCompleteInput(rawBody: unknown): AuthCompleteInput {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Body must be a JSON object");
  }
  const checked = AuthCompleteBodySchema.safeParse(rawBody);
  if (!checked.success) {
    const field = checked.error.issues[0]?.path[0];
    if (field === "deviceName") throw new HttpError(400, "Field 'deviceName' must be a string");
    if (field === "allowedServers") {
      throw new HttpError(400, "Field 'allowedServers' must be an array of server names");
    }
    if (field === "claimToken") throw new HttpError(400, "Field 'claimToken' must be a non-empty string");
    if (field === "username") throw new HttpError(400, "Field 'username' must be a string");
    if (field === "email") throw new HttpError(400, "Field 'email' must be a string");
    if (field === "code") throw new HttpError(400, "Field 'code' must be a 6-digit numeric string");
    throw new HttpError(400, "Invalid auth complete payload");
  }
  const data = checked.data;

  const deviceName = parseOptionalDeviceName(data.deviceName);
  const allowedServers = parseOptionalAllowedServers(data.allowedServers);
  const web = data.web === true;
  const returnTo = data.returnTo?.trim() || undefined;
  const hasClaimFields = data.claimToken !== undefined || data.username !== undefined;
  const hasCodeFields = data.email !== undefined || data.code !== undefined;

  if (hasClaimFields && hasCodeFields) {
    throw new HttpError(
      400,
      "Provide either { email, code } or { claimToken, username }, not both",
    );
  }

  if (hasClaimFields) {
    if (typeof data.claimToken !== "string" || data.claimToken.trim().length === 0) {
      throw new HttpError(400, "Field 'claimToken' must be a non-empty string");
    }
    const claimToken = data.claimToken.trim();
    if (claimToken.length > 256 || /[\s\r\n\0]/.test(claimToken)) {
      throw new HttpError(400, "Field 'claimToken' is malformed");
    }
    const username = parseUsername(data.username);
    return {
      step: "claim_username",
      claimToken,
      username,
      deviceName,
      ...(allowedServers !== undefined ? { allowedServers } : {}),
      ...(web ? { web: true } : {}),
      ...(returnTo ? { returnTo } : {}),
    };
  }

  const email = parseNormalizedEmail(data.email);
  const code = parseAuthCode(data.code);
  return {
    step: "verify_code",
    email,
    code,
    deviceName,
    ...(allowedServers !== undefined ? { allowedServers } : {}),
    ...(web ? { web: true } : {}),
    ...(returnTo ? { returnTo } : {}),
  };
}

function parseOptionalDeviceName(raw: unknown): string {
  if (raw === undefined || raw === null) {
    return "default";
  }
  if (typeof raw !== "string") {
    throw new HttpError(400, "Field 'deviceName' must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\r\n\0]/.test(trimmed)) {
    throw new HttpError(400, "Field 'deviceName' must be 1..128 printable characters");
  }
  return trimmed;
}

/**
 * Generate a cryptographically unbiased 6-digit numeric code (`000000`..`999999`).
 */
export function generateSixDigitCode(): string {
  const range = 1_000_000;
  const maxUnbiased = Math.floor(0x1_0000_0000 / range) * range;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    const val = buf[0] ?? 0;
    if (val < maxUnbiased) {
      return String(val % range).padStart(6, "0");
    }
  }
}

/**
 * Generate a single-use random username-claim token (256 bits of entropy).
 * When `email` is provided, embeds the base64url-encoded normalized email so
 * `POST /api/auth/complete` routes directly to `Identity.getByName(email)` in O(1)
 * without any global directory lookup.
 */
export function generateClaimToken(email?: string): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  if (email !== undefined) {
    const normalized = parseNormalizedEmail(email);
    const encodedEmail = base64UrlEncode(new TextEncoder().encode(normalized));
    return `mcpfs_claim_${encodedEmail}.${base64UrlEncode(bytes)}`;
  }
  return `mcpfs_claim_${base64UrlEncode(bytes)}`;
}

/**
 * Extract the normalized email embedded in a sharded claim token, or `null` if
 * the token uses the legacy opaque format or is malformed.
 */
export function extractEmailFromClaimToken(claimToken: string): string | null {
  if (!claimToken.startsWith("mcpfs_claim_")) {
    return null;
  }
  const rest = claimToken.slice("mcpfs_claim_".length);
  const dot = rest.indexOf(".");
  if (dot <= 0) {
    return null;
  }
  try {
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      base64UrlDecode(rest.slice(0, dot)),
    );
    return parseNormalizedEmail(raw);
  } catch {
    return null;
  }
}

export async function hashAuthCode(email: string, code: string): Promise<string> {
  return sha256Hex(`mcpfs:auth-code:v1:${email}:${code}`);
}

export async function hashClaimToken(claimToken: string): Promise<string> {
  return sha256Hex(`mcpfs:claim-token:v1:${claimToken}`);
}

/**
 * Constant-time comparison of two equal-length hex digests.
 */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length === 0 || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Derive a valid base username suggestion from a normalized email address.
 * Always returns a string satisfying `VALID_USERNAME_RE`.
 */
export function deriveBaseUsername(email: string): string {
  const local = email.split("@")[0] ?? "user";
  let cleaned = local
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 28)
    .replace(/-+$/, "");

  if (cleaned.length === 0) {
    cleaned = "user";
  } else if (cleaned.length < 3 || isReservedUsername(cleaned)) {
    cleaned = `${cleaned}-user`;
  }

  return VALID_USERNAME_RE.test(cleaned) && !isReservedUsername(cleaned) ? cleaned : "user1";
}

export function buildMagicLinkUrl(
  origin: string,
  code: string,
  callbackUrl: string,
  state?: string,
): string {
  const params = new URLSearchParams();
  params.set("code", code);
  params.set("callback", callbackUrl);
  if (state !== undefined) {
    params.set("state", state);
  }
  return `${origin}/auth/click?${params.toString()}`;
}

export function buildWebMagicLinkUrl(
  origin: string,
  email: string,
  code: string,
  returnTo?: string | null,
  desiredUsername?: string,
): string {
  const params = new URLSearchParams();
  params.set("email", email);
  params.set("code", code);
  if (returnTo) {
    params.set("return_to", returnTo);
  }
  if (desiredUsername) {
    params.set("username", desiredUsername);
  }
  return `${origin}/auth/click?${params.toString()}`;
}

export function buildWaitlistEmail(params: {
  readonly to: string;
  readonly from: string;
  readonly desiredUsername?: string;
}): AuthEmailMessage {
  const subject = "You're on the mcpfs waitlist";
  const handleLine = params.desiredUsername
    ? `We saved your spot (${params.desiredUsername}.${DEFAULT_PUBLIC_DOMAIN}) and will email you as soon as new spots open up.`
    : "We saved your spot and will email you as soon as new spots open up.";
  const safeHandleHtml = params.desiredUsername
    ? `<p style="margin:0 0 14px;color:#09090b;font-size:14px;">Saved username: <code style="padding:3px 7px;background:#f4f4f5;border:1px solid #e4e4e7;border-radius:6px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;">${escapeHtml(params.desiredUsername)}.${DEFAULT_PUBLIC_DOMAIN}</code></p>`
    : "";

  const text = [
    "Signups for mcpfs are currently closed.",
    "",
    handleLine,
    "",
    "To remove your email from the waitlist at any time, reply to this email or write to leandro@ostera.io.",
    `Privacy policy: https://${DEFAULT_PUBLIC_DOMAIN}/privacy`,
  ].join("\n");

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:32px 16px;background:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#09090b;">
    <span style="display:none;max-height:0;overflow:hidden;opacity:0;">Signups for mcpfs are currently closed. We saved your spot.</span>
    <div style="max-width:440px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px;">
      <div style="margin:0 0 18px;font-size:14px;font-weight:600;letter-spacing:-0.02em;color:#09090b;">
        <span style="display:inline-block;width:10px;height:10px;border-radius:3px;background:#188c7b;margin-right:8px;vertical-align:middle;"></span><span style="vertical-align:middle;">mcpfs</span>
      </div>
      <h1 style="margin:0 0 8px;font-size:19px;font-weight:600;letter-spacing:-0.02em;color:#09090b;">You're on the waitlist</h1>
      <p style="margin:0 0 14px;color:#52525b;font-size:14px;line-height:1.5;">Signups for mcpfs are currently closed. We'll email you as soon as new spots open up.</p>
      ${safeHandleHtml}
      <p style="margin:20px 0 0;color:#71717a;font-size:12.5px;line-height:1.5;">To remove your email from the waitlist at any time, reply to this email or write to leandro@ostera.io. <a href="https://${DEFAULT_PUBLIC_DOMAIN}/privacy" style="color:#52525b;">Privacy policy</a>.</p>
    </div>
  </body>
</html>`;

  return {
    from: { email: params.from, name: "mcpfs" },
    to: params.to,
    subject,
    text,
    html,
  };
}

export function buildSignInEmail(params: {
  readonly to: string;
  readonly from: string;
  readonly code: string;
  readonly magicLink?: string;
  readonly expiresMinutes?: number;
}): AuthEmailMessage {
  const expiresMinutes = params.expiresMinutes ?? Math.floor(AUTH_CODE_TTL_SECONDS / 60);
  const subject = `${params.code} is your mcpfs verification code`;

  const textLines = [
    `Your mcpfs verification code is: ${params.code}`,
    "",
  ];
  if (params.magicLink) {
    textLines.push("Or sign in with one click:", params.magicLink, "");
  }
  textLines.push(
    `This one-time verification code expires in ${expiresMinutes} minutes.`,
    "If you didn't request this sign-in, you can safely ignore this email.",
  );

  const safeCode = escapeHtml(params.code);
  const magicButtonHtml = params.magicLink
    ? `<p style="margin:20px 0 0;">
        <a href="${escapeHtml(params.magicLink)}" style="display:inline-block;padding:10px 18px;background:#09090b;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:14px;">Sign in to mcpfs</a>
      </p>`
    : "";

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:32px 16px;background:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#09090b;">
    <span style="display:none;max-height:0;overflow:hidden;opacity:0;">Your mcpfs verification code is ${safeCode}.</span>
    <div style="max-width:440px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px;">
      <div style="margin:0 0 18px;font-size:14px;font-weight:600;letter-spacing:-0.02em;color:#09090b;">
        <span style="display:inline-block;width:10px;height:10px;border-radius:3px;background:#188c7b;margin-right:8px;vertical-align:middle;"></span><span style="vertical-align:middle;">mcpfs</span>
      </div>
      <h1 style="margin:0 0 8px;font-size:19px;font-weight:600;letter-spacing:-0.02em;color:#09090b;">Sign in to mcpfs</h1>
      <p style="margin:0 0 14px;color:#52525b;font-size:14px;">Your verification code is:</p>
      <p style="margin:0 0 8px;">
        <code style="display:inline-block;padding:12px 20px;background:#f4f4f5;border:1px solid #e4e4e7;border-radius:8px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:28px;font-weight:700;letter-spacing:6px;color:#09090b;user-select:all;-webkit-user-select:all;">${safeCode}</code>
      </p>
      ${magicButtonHtml}
      <p style="margin:22px 0 0;color:#71717a;font-size:12.5px;line-height:1.5;">Expires in ${expiresMinutes} minutes. Ignore this email if you did not request it.</p>
    </div>
  </body>
</html>`;

  return {
    from: { email: params.from, name: "mcpfs" },
    to: params.to,
    subject,
    text: textLines.join("\n"),
    html,
  };
}

export function renderAuthClickHtml(code: string): string {
  const safeCode = escapeHtml(code);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sign-in code · mcpfs</title>
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <style>
      :root {
        --bg: #fafafa;
        --surface: #ffffff;
        --surface-subtle: #f4f4f5;
        --ink: #09090b;
        --ink-2: #52525b;
        --hair: rgba(9, 9, 11, 0.1);
        color-scheme: light;
        font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      @media (prefers-color-scheme: dark) {
        :root:not([data-theme="light"]) {
          --bg: #09090b;
          --surface: #111114;
          --surface-subtle: #16161a;
          --ink: #fafafa;
          --ink-2: #a1a1aa;
          --hair: rgba(255, 255, 255, 0.1);
          color-scheme: dark;
        }
      }
      :root[data-theme="dark"] {
        --bg: #09090b;
        --surface: #111114;
        --surface-subtle: #16161a;
        --ink: #fafafa;
        --ink-2: #a1a1aa;
        --hair: rgba(255, 255, 255, 0.1);
        color-scheme: dark;
      }
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; background: var(--bg); color: var(--ink); -webkit-font-smoothing: antialiased; }
      main { width: 100%; max-width: 400px; padding: 26px; background: var(--surface); border: 1px solid var(--hair); border-radius: 12px; text-align: center; }
      .brand { display: inline-flex; align-items: center; gap: 8px; margin-bottom: 14px; font-weight: 600; font-size: 14px; letter-spacing: -0.02em; }
      .brand img { width: 22px; height: 22px; border-radius: 5px; display: block; }
      h1 { margin: 0 0 6px; font-size: 19px; font-weight: 600; letter-spacing: -0.025em; }
      p { margin: 0 0 18px; color: var(--ink-2); font-size: 13.5px; line-height: 1.45; }
      .code { display: inline-block; padding: 12px 22px; background: var(--surface-subtle); border: 1px solid var(--hair); border-radius: 8px; font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 30px; font-weight: 700; letter-spacing: 6px; user-select: all; -webkit-user-select: all; }
    </style>
  </head>
  <body>
    <main>
      <div class="brand"><img src="/favicon.svg" width="22" height="22" alt="" /><span>mcpfs</span></div>
      <h1>Sign-in code</h1>
      <p>Paste into your terminal.</p>
      <div class="code">${safeCode}</div>
    </main>
  </body>
</html>`;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
