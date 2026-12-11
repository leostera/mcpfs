import {
  escapeHtml,
  parseNormalizedEmail,
} from "../email-auth.js";
import { base64UrlDecode, base64UrlEncode, sha256Hex } from "../secrets.js";
import {
  HttpError,
  isRecord,
  OAuthAuthorizeQuerySchema,
  OAuthRegisterBodySchema,
  OAuthTokenBodySchema,
  type PublicServerInfo,
} from "../types.js";
import { sanitizeWebReturnTo } from "./web-auth.js";

export const OAUTH_CODE_TTL_MS = 5 * 60_000;
export const OAUTH_CLIENT_TTL_MS = 90 * 24 * 60 * 60_000;
export const OAUTH_CSRF_COOKIE_NAME = "mcpfs_oauth_csrf";

const OAUTH_CODE_PREFIX = "mcpfs_code_";
const OAUTH_SEALED_CLIENT_PREFIX = "mcpfs_c1_";
const OAUTH_CLIENT_HKDF_INFO = "mcpfs:oauth-dcr-client:v1";
const OAUTH_CLIENT_AAD = "mcpfs:oauth-dcr-client:v1";
const OAUTH_CODE_SECRET_BYTES = 32;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const PKCE_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export interface RegisteredOAuthClient {
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUris: readonly string[];
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface ParsedOAuthAuthCode {
  readonly userId: string;
  readonly fullCode: string;
}

export interface OAuthAuthorizeParams {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: "S256";
  readonly state: string | null;
  readonly scope: string;
}

export interface OAuthTokenInput {
  readonly grantType: string;
  readonly code: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
}

export function buildMcpCorsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    "Access-Control-Max-Age": "86400",
  };
}

export function handleMcpCorsPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: buildMcpCorsHeaders(),
  });
}

export function withMcpCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(buildMcpCorsHeaders())) {
    if (!headers.has(k)) {
      headers.set(k, v);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function buildMcpWwwAuthenticateHeader(origin: string): string {
  return `Bearer realm="mcpfs", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
}

export function buildProtectedResourceMetadataPayload(url: URL): Record<string, unknown> {
  return {
    resource: `${url.origin}/mcp`,
    authorization_servers: [url.origin],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp"],
  };
}

export function buildAuthorizationServerMetadataPayload(url: URL): Record<string, unknown> {
  return {
    issuer: url.origin,
    authorization_endpoint: `${url.origin}/oauth/authorize`,
    token_endpoint: `${url.origin}/oauth/token`,
    registration_endpoint: `${url.origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    scopes_supported: ["mcp"],
  };
}

export function handleProtectedResourceMetadata(url: URL): Response {
  return Response.json(buildProtectedResourceMetadataPayload(url), {
    status: 200,
    headers: {
      "Cache-Control": "public, max-age=300, stale-while-revalidate=3600",
      ...buildMcpCorsHeaders(),
    },
  });
}

export function handleAuthorizationServerMetadata(url: URL): Response {
  return Response.json(buildAuthorizationServerMetadataPayload(url), {
    status: 200,
    headers: {
      "Cache-Control": "public, max-age=300, stale-while-revalidate=3600",
      ...buildMcpCorsHeaders(),
    },
  });
}

export function validateOAuthRedirectUri(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new HttpError(400, "Each redirect_uri must be a string", undefined, "invalid_redirect_uri");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\r\n\0]/.test(trimmed)) {
    throw new HttpError(400, "Invalid redirect_uri format", undefined, "invalid_redirect_uri");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, "Malformed redirect_uri URL", undefined, "invalid_redirect_uri");
  }
  if (parsed.hash !== "") {
    throw new HttpError(
      400,
      "redirect_uri must not contain a fragment component",
      undefined,
      "invalid_redirect_uri",
    );
  }
  const proto = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  if (proto === "https:") {
    if (!host) {
      throw new HttpError(400, "redirect_uri requires a hostname", undefined, "invalid_redirect_uri");
    }
    return trimmed;
  }
  if (proto === "http:" && (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1")) {
    return trimmed;
  }
  throw new HttpError(
    400,
    "redirect_uri must use https:// (or http://localhost / http://127.0.0.1)",
    undefined,
    "invalid_redirect_uri",
  );
}

export function parseOAuthRegisterInput(rawBody: unknown): {
  readonly clientName: string;
  readonly redirectUris: readonly string[];
} {
  if (!isRecord(rawBody)) {
    throw new HttpError(400, "Registration payload must be a JSON object", undefined, "invalid_client_metadata");
  }
  const parsed = OAuthRegisterBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new HttpError(
      400,
      "Field 'redirect_uris' must be a non-empty array of up to 16 URIs",
      undefined,
      "invalid_redirect_uri",
    );
  }
  const seen = new Set<string>();
  const redirectUris: string[] = [];
  for (const item of parsed.data.redirect_uris) {
    const uri = validateOAuthRedirectUri(item);
    if (!seen.has(uri)) {
      seen.add(uri);
      redirectUris.push(uri);
    }
  }
  let clientName = "";
  if (typeof parsed.data.client_name === "string") {
    clientName = parsed.data.client_name.trim().replace(/[\r\n\0]/g, "").slice(0, 80);
  }
  if (!clientName) {
    try {
      clientName = new URL(redirectUris[0] ?? "").hostname || "MCP Client";
    } catch {
      clientName = "MCP Client";
    }
  }
  return { clientName, redirectUris };
}

async function deriveOAuthClientKey(masterKeyMaterial: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(masterKeyMaterial),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("mcpfs:oauth-dcr"),
      info: encoder.encode(OAUTH_CLIENT_HKDF_INFO),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Stateless OAuth 2.1 Dynamic Client Registration: seals the immutable client
 * metadata directly into an authenticated AES-256-GCM `client_id` (`mcpfs_c1_...`).
 * Zero Durable Objects, zero storage, zero alarms.
 */
export async function sealOAuthClient(
  rawInput: unknown,
  masterKeyMaterial: string,
  nowMs = Date.now(),
): Promise<RegisteredOAuthClient> {
  const parsed = parseOAuthRegisterInput(rawInput);
  const expiresAtMs = nowMs + OAUTH_CLIENT_TTL_MS;
  const key = await deriveOAuthClientKey(masterKeyMaterial);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const plaintext = encoder.encode(
    JSON.stringify({
      n: parsed.clientName,
      r: parsed.redirectUris,
      c: nowMs,
      e: expiresAtMs,
    }),
  );
  const ctBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(OAUTH_CLIENT_AAD) },
    key,
    plaintext,
  );
  const ct = new Uint8Array(ctBuf);
  const combined = new Uint8Array(iv.byteLength + ct.byteLength);
  combined.set(iv, 0);
  combined.set(ct, iv.byteLength);
  const clientId = `${OAUTH_SEALED_CLIENT_PREFIX}${base64UrlEncode(combined)}`;
  return {
    clientId,
    clientName: parsed.clientName,
    redirectUris: parsed.redirectUris,
    createdAtMs: nowMs,
    expiresAtMs,
  };
}

export async function unsealOAuthClient(
  clientId: string,
  masterKeyMaterial: string,
  nowMs = Date.now(),
): Promise<RegisteredOAuthClient | null> {
  if (!clientId.startsWith(OAUTH_SEALED_CLIENT_PREFIX)) {
    return null;
  }
  const encoded = clientId.slice(OAUTH_SEALED_CLIENT_PREFIX.length);
  if (!encoded || !BASE64URL_RE.test(encoded)) {
    return null;
  }
  try {
    const combined = base64UrlDecode(encoded);
    if (combined.byteLength <= 12 + 16) {
      return null;
    }
    const iv = combined.slice(0, 12);
    const ct = combined.slice(12);
    const key = await deriveOAuthClientKey(masterKeyMaterial);
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(OAUTH_CLIENT_AAD) },
      key,
      ct,
    );
    const raw: unknown = JSON.parse(decoder.decode(new Uint8Array(plainBuf)));
    if (
      !isRecord(raw) ||
      typeof raw.n !== "string" ||
      !Array.isArray(raw.r) ||
      !raw.r.every((u): u is string => typeof u === "string") ||
      typeof raw.c !== "number" ||
      typeof raw.e !== "number"
    ) {
      return null;
    }
    if (raw.e <= nowMs) {
      return null;
    }
    return {
      clientId,
      clientName: raw.n,
      redirectUris: raw.r,
      createdAtMs: raw.c,
      expiresAtMs: raw.e,
    };
  } catch {
    return null;
  }
}

export function generateOAuthClientId(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return `mcpfs_client_${base64UrlEncode(bytes)}`;
}

export function generateOAuthAuthCode(userId: string): string {
  const userPart = base64UrlEncode(encoder.encode(userId));
  const secretBytes = new Uint8Array(OAUTH_CODE_SECRET_BYTES);
  crypto.getRandomValues(secretBytes);
  return `${OAUTH_CODE_PREFIX}${userPart}.${base64UrlEncode(secretBytes)}`;
}

export function parseOAuthAuthCode(raw: string): ParsedOAuthAuthCode | null {
  if (!raw.startsWith(OAUTH_CODE_PREFIX)) return null;
  const body = raw.slice(OAUTH_CODE_PREFIX.length);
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
    return { userId, fullCode: raw };
  } catch {
    return null;
  }
}

export async function computePkceS256(codeVerifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(codeVerifier));
  return base64UrlEncode(new Uint8Array(digest));
}

export function constantTimeEqualStrings(a: string, b: string): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function parseAuthorizeParams(params: URLSearchParams): OAuthAuthorizeParams {
  const responseType = params.get("response_type")?.trim() ?? "";
  if (responseType !== "code") {
    throw new HttpError(400, "Unsupported response_type (expected 'code')", undefined, "unsupported_response_type");
  }
  const rawInput = {
    response_type: responseType,
    client_id: params.get("client_id")?.trim() ?? "",
    redirect_uri: params.get("redirect_uri")?.trim() ?? "",
    code_challenge: params.get("code_challenge")?.trim() ?? "",
    code_challenge_method: params.get("code_challenge_method")?.trim() ?? "",
    ...(params.get("state") ? { state: params.get("state") ?? undefined } : {}),
    ...(params.get("scope") ? { scope: params.get("scope") ?? undefined } : {}),
  };
  const checked = OAuthAuthorizeQuerySchema.safeParse(rawInput);
  if (!checked.success) {
    const field = checked.error.issues[0]?.path[0];
    if (field === "code_challenge_method") {
      throw new HttpError(
        400,
        "PKCE code_challenge_method must be 'S256'",
        undefined,
        "invalid_request",
      );
    }
    throw new HttpError(
      400,
      `Missing or invalid ${typeof field === "string" ? field : "authorization parameter"}`,
      undefined,
      "invalid_request",
    );
  }
  if (checked.data.client_id.length > 4096) {
    throw new HttpError(400, "Missing or invalid client_id", undefined, "invalid_request");
  }
  if (!BASE64URL_RE.test(checked.data.code_challenge)) {
    throw new HttpError(400, "Missing or invalid code_challenge", undefined, "invalid_request");
  }
  const rawState = params.get("state");
  const state = rawState !== null && rawState.length > 0 && rawState.length <= 512 ? rawState : null;
  const scope = checked.data.scope?.trim() || "mcp";
  return {
    clientId: checked.data.client_id,
    redirectUri: checked.data.redirect_uri,
    codeChallenge: checked.data.code_challenge,
    codeChallengeMethod: "S256",
    state,
    scope,
  };
}

export async function parseTokenRequestBody(request: Request): Promise<OAuthTokenInput> {
  const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();
  let rawFields: Record<string, unknown>;

  if (contentType.includes("application/json")) {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      throw new HttpError(400, "Invalid JSON token request body", undefined, "invalid_request");
    }
    if (!isRecord(raw)) {
      throw new HttpError(400, "Token request body must be an object", undefined, "invalid_request");
    }
    rawFields = raw;
  } else {
    const text = await request.text();
    const form = new URLSearchParams(text);
    rawFields = {
      grant_type: form.get("grant_type") ?? "",
      code: form.get("code") ?? "",
      client_id: form.get("client_id") ?? "",
      redirect_uri: form.get("redirect_uri") ?? "",
      code_verifier: form.get("code_verifier") ?? "",
    };
  }

  const grantType = typeof rawFields.grant_type === "string" ? rawFields.grant_type.trim() : "";
  if (grantType !== "authorization_code") {
    throw new HttpError(
      400,
      "Unsupported grant_type (expected 'authorization_code')",
      undefined,
      "unsupported_grant_type",
    );
  }
  const parsed = OAuthTokenBodySchema.safeParse(rawFields);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "code_verifier") {
      throw new HttpError(
        400,
        "Field 'code_verifier' is required and must be 43..128 unreserved characters",
        undefined,
        "invalid_grant",
      );
    }
    throw new HttpError(
      400,
      "Fields 'code', 'client_id', and 'redirect_uri' are required",
      undefined,
      "invalid_request",
    );
  }
  if (!PKCE_RE.test(parsed.data.code_verifier)) {
    throw new HttpError(
      400,
      "Field 'code_verifier' is required and must be 43..128 unreserved characters",
      undefined,
      "invalid_grant",
    );
  }
  return {
    grantType: parsed.data.grant_type.trim(),
    code: parsed.data.code,
    clientId: parsed.data.client_id,
    redirectUri: parsed.data.redirect_uri,
    codeVerifier: parsed.data.code_verifier,
  };
}

export function buildOAuthCsrfCookie(token: string, isHttps: boolean): string {
  const parts = [
    `${OAUTH_CSRF_COOKIE_NAME}=${token}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/oauth/authorize",
    "Max-Age=600",
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export function clearOAuthCsrfCookie(isHttps: boolean): string {
  const parts = [
    `${OAUTH_CSRF_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/oauth/authorize",
    "Max-Age=0",
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export function generateOAuthCsrfToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export function oauthJsonError(
  status: number,
  error: string,
  description: string,
): Response {
  return Response.json(
    { error, error_description: description },
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        Pragma: "no-cache",
        ...buildMcpCorsHeaders(),
      },
    },
  );
}

export function buildAuthorizeRedirectUrl(
  redirectUri: string,
  params: Record<string, string | null | undefined>,
): string {
  const target = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value.length > 0) {
      target.searchParams.set(key, value);
    }
  }
  return target.toString();
}

export function renderMcpEndpointHtml(opts: {
  readonly endpointUrl: string;
  readonly account: string | null;
}): string {
  const heading = opts.account ? `@${opts.account}'s MCP endpoint` : "mcpfs MCP endpoint";
  const safeEndpoint = escapeHtml(opts.endpointUrl);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(heading)} · mcpfs</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>${OAUTH_UI_CSS}
.ep-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 6px 6px 12px;
  border: 1px solid var(--hair);
  border-radius: 10px;
  background: var(--bg);
  margin: 0 0 16px;
}
.ep-url {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12.5px;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--hair);
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 150ms cubic-bezier(0.22, 1, 0.36, 1), transform 80ms cubic-bezier(0.22, 1, 0.36, 1);
}
.copy-btn:active { transform: scale(0.98); }
.copy-btn[data-copied="true"] { color: var(--ok); }
.icon-slot { position: relative; width: 13px; height: 13px; display: inline-block; }
.icon-slot svg {
  position: absolute;
  inset: 0;
  width: 13px;
  height: 13px;
  transition: opacity 250ms ease-in-out, transform 250ms ease-in-out, filter 250ms ease-in-out;
}
.copy-btn .ic-check { opacity: 0; transform: scale(0.6); filter: blur(2px); }
.copy-btn[data-copied="true"] .ic-copy { opacity: 0; transform: scale(0.6); filter: blur(2px); }
.copy-btn[data-copied="true"] .ic-check { opacity: 1; transform: scale(1); filter: blur(0); }
.cta-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 36px;
  border-radius: 8px;
  background: var(--primary);
  color: var(--primary-ink);
  text-decoration: none;
  font-size: 13.5px;
  font-weight: 500;
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition-duration: 0.01ms !important; }
}
</style>
</head>
<body>
<main class="wrap">
  <section class="card">
    <div class="brand"><img src="/favicon.svg" width="22" height="22" alt="" class="brand-logo" /><span>mcpfs</span></div>
    <h1>${escapeHtml(heading)}</h1>
    <p class="desc">Connect ChatGPT, Claude, Cursor, or Managed Agents to this URL.</p>
    <div class="ep-row">
      <code class="ep-url mono" id="mcp-ep">${safeEndpoint}</code>
      <button type="button" class="copy-btn" id="copy-ep" aria-label="Copy MCP endpoint URL">
        <span class="icon-slot">
          <svg class="ic-copy" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
          <svg class="ic-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
        </span>
        <span id="copy-lbl">Copy</span>
      </button>
    </div>
    <a class="cta-link" href="/mcp_servers">Open MCP Servers</a>
  </section>
</main>
<script>
(function(){
  var btn = document.getElementById("copy-ep");
  var lbl = document.getElementById("copy-lbl");
  var url = document.getElementById("mcp-ep").textContent || "";
  var t = null;
  btn.addEventListener("click", async function(){
    try {
      await navigator.clipboard.writeText(url);
      btn.setAttribute("data-copied", "true");
      lbl.textContent = "Copied";
      if (t) clearTimeout(t);
      t = setTimeout(function(){ btn.removeAttribute("data-copied"); lbl.textContent = "Copy"; }, 1800);
    } catch {}
  });
})();
</script>
</body>
</html>`;
}

export function renderOAuthErrorHtml(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} · mcpfs</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>${OAUTH_UI_CSS}</style>
</head>
<body>
<main class="wrap">
  <section class="card">
    <div class="card-top">
      <div class="brand"><img src="/favicon.svg" width="22" height="22" alt="" class="brand-logo" /><span>mcpfs</span></div>
      <span class="pill err">Error</span>
    </div>
    <h1>${escapeHtml(title)}</h1>
    <p class="desc">${escapeHtml(message)}</p>
    <a class="btn btn-primary full cta-btn" href="/mcp_servers">Return to mcpfs</a>
  </section>
</main>
</body>
</html>`;
}

export function renderOAuthConsentHtml(opts: {
  readonly username: string;
  readonly client: RegisteredOAuthClient;
  readonly params: OAuthAuthorizeParams;
  readonly servers: readonly PublicServerInfo[];
  readonly csrfToken: string;
}): string {
  let redirectHost = opts.params.redirectUri;
  try {
    redirectHost = new URL(opts.params.redirectUri).host;
  } catch {
    // keep raw string
  }

  const serverItems = opts.servers
    .map(
      (srv) => `<label class="srv-item">
        <input type="checkbox" name="server" value="${escapeHtml(srv.name)}" checked />
        <span class="mono">${escapeHtml(srv.name)}</span>
        <span class="srv-meta">${typeof srv.toolsCount === "number" ? `${srv.toolsCount} tools` : srv.status ?? "ready"}</span>
      </label>`,
    )
    .join("");

  const scopeSelectorHtml =
    opts.servers.length > 0
      ? `<fieldset class="scope-box">
          <legend>Server access</legend>
          <label class="radio-row">
            <input type="radio" name="scope_mode" value="all" checked id="scope-all" />
            <span>All servers (including future apps)</span>
          </label>
          <label class="radio-row">
            <input type="radio" name="scope_mode" value="selected" id="scope-selected" />
            <span>Only selected servers</span>
          </label>
          <div class="srv-list" id="srv-list" hidden>${serverItems}</div>
        </fieldset>`
      : `<input type="hidden" name="scope_mode" value="all" />`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Authorize ${escapeHtml(opts.client.clientName)} · mcpfs</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>${OAUTH_UI_CSS}</style>
</head>
<body>
<main class="wrap">
  <section class="card">
    <div class="brand"><img src="/favicon.svg" width="22" height="22" alt="" class="brand-logo" /><span>mcpfs</span></div>
    <h1>Allow ${escapeHtml(opts.client.clientName)} to connect?</h1>
    <p class="desc">
      <strong>${escapeHtml(opts.client.clientName)}</strong> (<span class="mono">${escapeHtml(redirectHost)}</span>)
      for <strong>@${escapeHtml(opts.username)}</strong>.
    </p>
    <form method="POST" action="/oauth/authorize" id="consent-form">
      <input type="hidden" name="csrf" value="${escapeHtml(opts.csrfToken)}" />
      <input type="hidden" name="response_type" value="code" />
      <input type="hidden" name="client_id" value="${escapeHtml(opts.params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(opts.params.redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(opts.params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="S256" />
      <input type="hidden" name="scope" value="${escapeHtml(opts.params.scope)}" />
      ${opts.params.state !== null ? `<input type="hidden" name="state" value="${escapeHtml(opts.params.state)}" />` : ""}
      ${scopeSelectorHtml}
      <div class="actions">
        <button class="btn" type="submit" name="decision" value="deny">Deny</button>
        <button class="btn btn-primary" type="submit" name="decision" value="approve">Approve</button>
      </div>
    </form>
  </section>
</main>
<script>
(function(){
  var all = document.getElementById("scope-all");
  var sel = document.getElementById("scope-selected");
  var list = document.getElementById("srv-list");
  if (!all || !sel || !list) return;
  function sync(){ list.hidden = !sel.checked; }
  all.addEventListener("change", sync);
  sel.addEventListener("change", sync);
  sync();
})();
</script>
</body>
</html>`;
}

export function renderOAuthSignInHtml(opts: {
  readonly client: RegisteredOAuthClient | null;
  readonly returnTo: string;
  readonly tenantSubdomain: string | null;
  readonly publicDomain?: string | null;
  readonly initialClaimToken?: string | null;
  readonly initialSuggestedUsername?: string | null;
}): string {
  const safeReturn = sanitizeWebReturnTo(opts.returnTo) ?? "/mcp_servers";
  const clientName = opts.client?.clientName ?? null;
  const pageTitle = clientName
    ? `Sign in to authorize ${escapeHtml(clientName)} · mcpfs`
    : "Sign in · mcpfs";
  const payload = JSON.stringify({
    clientName,
    returnTo: safeReturn,
    tenant: opts.tenantSubdomain,
    publicDomain: opts.publicDomain === undefined ? "mcpfs.xyz" : opts.publicDomain,
    claimToken: opts.initialClaimToken?.trim() || null,
    suggestedUsername: opts.initialSuggestedUsername?.trim() || "",
  })
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${pageTitle}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>${OAUTH_UI_CSS}</style>
</head>
<body>
<main class="wrap">
  <section class="card" id="signin-root"></section>
</main>
<script id="oauth-signin-boot" type="application/json">${payload}</script>
<script>
(function(){
  var boot = JSON.parse(document.getElementById("oauth-signin-boot").textContent || "{}");
  var root = document.getElementById("signin-root");
  var st = {
    step: boot.claimToken ? "claim" : "email",
    email: "",
    code: "",
    claimToken: boot.claimToken || "",
    username: boot.suggestedUsername || "",
    devCode: null,
    err: null,
    busy: false
  };
  if (boot.claimToken && window.history && window.history.replaceState) {
    try {
      var cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete("claim");
      cleanUrl.searchParams.delete("suggested");
      window.history.replaceState(null, "", cleanUrl.pathname + cleanUrl.search);
    } catch {}
  }
  function esc(v){ return String(v||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;"); }
  async function post(path, body){
    var res = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Requested-With": "mcpfs-web" },
      body: JSON.stringify(body)
    });
    var data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    return data;
  }
  function render(){
    var errHtml = st.err ? '<div class="alert err">' + esc(st.err) + '</div>' : '';
    var header = '<div class="brand"><img src="/favicon.svg" width="22" height="22" alt="" class="brand-logo" /><span>mcpfs</span></div>';
    if (st.step === "email") {
      var heading = boot.clientName ? ('Sign in to authorize ' + esc(boot.clientName)) : ('Sign in' + (boot.tenant ? ' to @' + esc(boot.tenant) : ''));
      root.innerHTML = header
        + '<h1>' + heading + '</h1>'
        + errHtml
        + '<form id="f-email"><div class="field"><label for="i-email">Email address</label>'
        + '<input id="i-email" type="email" required autocomplete="email" placeholder="you@example.com" value="' + esc(st.email) + '" /></div>'
        + '<button class="btn btn-primary full" type="submit"' + (st.busy ? " disabled" : "") + '>' + (st.busy ? "Sending code…" : "Continue with email") + '</button></form>';
      document.getElementById("f-email").addEventListener("submit", async function(ev){
        ev.preventDefault();
        st.email = document.getElementById("i-email").value.trim();
        st.busy = true; st.err = null; render();
        try {
          var r = await post("/api/auth/start", { email: st.email, web: true, returnTo: boot.returnTo });
          st.devCode = r.devCode || null;
          st.step = "code";
        } catch (e) { st.err = e.message; }
        st.busy = false; render();
      });
    } else if (st.step === "code") {
      root.innerHTML = header
        + '<h1>Enter code</h1>'
        + '<p class="desc">Sent to <strong>' + esc(st.email) + '</strong></p>'
        + (st.devCode ? '<div class="alert ok">Local dev code: <code class="mono">' + esc(st.devCode) + '</code></div>' : '')
        + errHtml
        + '<form id="f-code"><div class="field"><label for="i-code">6-digit code</label>'
        + '<input id="i-code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autocomplete="one-time-code" placeholder="123456" value="' + esc(st.code) + '" /></div>'
        + '<div class="actions"><button class="btn" type="button" id="b-back">Back</button>'
        + '<button class="btn btn-primary" type="submit"' + (st.busy ? " disabled" : "") + '>' + (st.busy ? "Verifying…" : "Verify &amp; continue") + '</button></div></form>';
      document.getElementById("b-back").addEventListener("click", function(){ st.step = "email"; st.err = null; render(); });
      document.getElementById("f-code").addEventListener("submit", async function(ev){
        ev.preventDefault();
        st.code = document.getElementById("i-code").value.trim();
        st.busy = true; st.err = null; render();
        try {
          var r = await post("/api/auth/complete", { email: st.email, code: st.code, web: true, returnTo: boot.returnTo });
          if (r.status === "needs_username") {
            st.claimToken = r.claimToken; st.username = r.suggestedUsername || ""; st.step = "claim";
          } else {
            window.location.assign(r.redirectUrl || boot.returnTo || "/mcp_servers");
            return;
          }
        } catch (e) { st.err = e.message; }
        st.busy = false; render();
      });
    } else {
      var domainSuffix = boot.publicDomain ? '<span class="domain-suffix mono">.' + esc(boot.publicDomain) + '</span>' : '';
      var inputStyle = boot.publicDomain ? '' : ' style="text-align:left;padding:0 12px"';
      root.innerHTML = header
        + '<h1>Choose username</h1>'
        + errHtml
        + '<form id="f-claim"><div class="field"><label for="i-user">Username</label>'
        + '<div class="domain-input"><input id="i-user"' + inputStyle + ' type="text" required minlength="3" maxlength="32" pattern="[a-z0-9][a-z0-9-]{1,30}[a-z0-9]" autocomplete="username" placeholder="alice" value="' + esc(st.username) + '" />' + domainSuffix + '</div></div>'
        + '<button class="btn btn-primary full" type="submit"' + (st.busy ? " disabled" : "") + '>' + (st.busy ? "Creating…" : "Create account") + '</button></form>';
      document.getElementById("f-claim").addEventListener("submit", async function(ev){
        ev.preventDefault();
        st.username = document.getElementById("i-user").value.trim();
        st.busy = true; st.err = null; render();
        try {
          var r = await post("/api/auth/complete", { claimToken: st.claimToken, username: st.username, web: true, returnTo: boot.returnTo });
          window.location.assign(r.redirectUrl || boot.returnTo || "/mcp_servers");
          return;
        } catch (e) { st.err = e.message; }
        st.busy = false; render();
      });
    }
  }
  render();
})();
</script>
</body>
</html>`;
}

export async function hashOAuthAuthCode(rawCode: string): Promise<string> {
  return sha256Hex(`mcpfs:oauth-code:v1:${rawCode}`);
}

export function normalizeSafeEmailForOAuth(raw: string): string {
  return parseNormalizedEmail(raw);
}

const OAUTH_UI_CSS = `
:root {
  --bg: #fafafa;
  --surface: #ffffff;
  --surface-subtle: #f4f4f5;
  --ink: #09090b;
  --ink-2: #52525b;
  --ink-3: #71717a;
  --hair: rgba(9, 9, 11, 0.1);
  --hair-strong: rgba(9, 9, 11, 0.18);
  --accent: #188c7b;
  --primary: #09090b;
  --primary-ink: #ffffff;
  --ok-bg: rgba(22, 163, 74, 0.1);
  --ok: #15803d;
  --err-bg: rgba(220, 38, 38, 0.1);
  --err: #b91c1c;
  color-scheme: light;
  font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  caret-color: var(--accent);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #09090b;
    --surface: #111114;
    --surface-subtle: #16161a;
    --ink: #fafafa;
    --ink-2: #a1a1aa;
    --ink-3: #71717a;
    --hair: rgba(255, 255, 255, 0.1);
    --hair-strong: rgba(255, 255, 255, 0.2);
    --accent: #4ecbb9;
    --primary: #fafafa;
    --primary-ink: #09090b;
    --ok-bg: rgba(34, 197, 94, 0.14);
    --ok: #4ade80;
    --err-bg: rgba(239, 68, 68, 0.16);
    --err: #f87171;
    color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --bg: #09090b;
  --surface: #111114;
  --surface-subtle: #16161a;
  --ink: #fafafa;
  --ink-2: #a1a1aa;
  --ink-3: #71717a;
  --hair: rgba(255, 255, 255, 0.1);
  --hair-strong: rgba(255, 255, 255, 0.2);
  --accent: #4ecbb9;
  --primary: #fafafa;
  --primary-ink: #09090b;
  --ok-bg: rgba(34, 197, 94, 0.14);
  --ok: #4ade80;
  --err-bg: rgba(239, 68, 68, 0.16);
  --err: #f87171;
  color-scheme: dark;
}
* { box-sizing: border-box; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--ink); -webkit-font-smoothing: antialiased; font-size: 14px; line-height: 1.45; }
.wrap { min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; }
.card { width: 100%; max-width: 400px; background: var(--surface); border: 1px solid var(--hair); border-radius: 12px; padding: 26px; }
.card-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px; letter-spacing: -0.02em; }
.brand-logo { width: 22px; height: 22px; display: block; flex-shrink: 0; border-radius: 5px; }
.pill { display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 500; }
.pill.err { background: var(--err-bg); color: var(--err); }
h1 { margin: 14px 0 8px; font-size: 19px; font-weight: 600; letter-spacing: -0.025em; }
.desc { margin: 0 0 16px; font-size: 13.5px; color: var(--ink-2); line-height: 1.5; }
.mono { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 0.92em; }
.field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
.field label { font-size: 12px; font-weight: 500; color: var(--ink-2); }
.field input { width: 100%; height: 36px; padding: 0 11px; border: 1px solid var(--hair-strong); border-radius: 8px; background: var(--bg); color: var(--ink); font: inherit; font-size: 13.5px; }
.domain-input { display: flex; align-items: center; border: 1px solid var(--hair-strong); border-radius: 8px; background: var(--bg); overflow: hidden; }
.domain-input input { flex: 1 1 auto; min-width: 0; border: 0; border-radius: 0; background: transparent; outline: none; }
.domain-suffix { padding: 0 10px 0 4px; color: var(--ink-3); font-size: 12.5px; user-select: none; white-space: nowrap; }
.scope-box { border: 1px solid var(--hair); border-radius: 10px; padding: 12px; margin: 0 0 16px; }
.scope-box legend { font-size: 12px; font-weight: 600; color: var(--ink-2); padding: 0 4px; }
.scope-box input { accent-color: var(--accent); }
.radio-row { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 4px 0; cursor: pointer; }
.srv-list { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--hair); display: flex; flex-direction: column; gap: 6px; max-height: 180px; overflow-y: auto; }
.srv-item { display: flex; align-items: center; gap: 8px; font-size: 12.5px; cursor: pointer; }
.srv-meta { margin-left: auto; font-size: 11.5px; color: var(--ink-3); }
.actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; }
.btn { display: inline-flex; align-items: center; justify-content: center; height: 36px; padding: 0 14px; border-radius: 8px; border: 1px solid var(--hair-strong); background: var(--surface); color: var(--ink); font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; text-decoration: none; }
.btn-primary { background: var(--primary); border-color: var(--primary); color: var(--primary-ink); }
.btn.full { width: 100%; }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.alert { padding: 9px 12px; border-radius: 8px; font-size: 12.5px; margin-bottom: 14px; }
.alert.err { background: var(--err-bg); color: var(--err); }
.alert.ok { background: var(--ok-bg); color: var(--ok); }
@media (max-width: 640px) {
  .field input { font-size: 16px; }
}
`;
