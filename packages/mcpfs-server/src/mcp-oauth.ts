import { isLoopbackHost } from "./auth.js";
import { timingSafeEqualHex } from "./email-auth.js";
import type { FetchLike } from "./mcp-client.js";
import {
  base64UrlDecode,
  base64UrlEncode,
  sealOAuthState,
  sha256Hex,
  unsealOAuthState,
} from "./secrets.js";
import { HttpError, isRecord } from "./types.js";

export const OAUTH_FLOW_COOKIE_NAME = "mcpfs_oauth_flow";
export const OAUTH_FLOW_TOKEN_PREFIX = "mcpfs_flow_";
export const OAUTH_FLOW_TTL_MS = 10 * 60 * 1000;
export const OAUTH_HTTP_TIMEOUT_MS = 15_000;
export const OAUTH_CLIENT_METADATA_PATH = "/oauth/client.json";

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export interface OAuthDiscovery {
  readonly resource: string;
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string | null;
  readonly clientIdMetadataDocumentSupported?: boolean;
  readonly scopes: readonly string[];
  /**
   * Scopes explicitly demanded by the resource server via a `WWW-Authenticate`
   * `scope="..."` challenge (RFC 6750 / MCP step-up authorization). Unlike RFC 9728
   * `scopes_supported` (which may advertise optional/tiered scopes), every non-meta
   * scope here is required on the returned token when the AS reports granted scopes.
   */
  readonly requiredScopes?: readonly string[];
}

export interface OAuthClientMetadataDocument {
  readonly client_id: string;
  readonly client_name: string;
  readonly client_uri: string;
  readonly redirect_uris: readonly string[];
  readonly grant_types: readonly ["authorization_code", "refresh_token"];
  readonly response_types: readonly ["code"];
  readonly token_endpoint_auth_method: "none";
}

export interface OAuthClient {
  readonly clientId: string;
  readonly clientSecret: string | null;
}

export interface OAuthGrant {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAtMs: number | null;
  readonly grantedScopes?: readonly string[];
}

export interface SealedOAuthStatePayload {
  readonly v: 1;
  readonly accountId: string;
  readonly serverName: string;
  readonly flowHash: string;
  readonly nonceHash: string;
  readonly exp: number;
}

export interface ParsedFlowToken {
  readonly accountId: string;
  readonly fullToken: string;
}

export class OAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OAuthError";
  }
}

export class OAuthGrantRefusedError extends OAuthError {
  constructor(message: string) {
    super(message);
    this.name = "OAuthGrantRefusedError";
  }
}

export function generateOAuthFlowToken(accountId: string): string {
  if (!accountId || accountId.length > 256 || /[\r\n\0]/.test(accountId)) {
    throw new HttpError(400, "Invalid accountId for OAuth flow token");
  }
  const userPart = base64UrlEncode(encoder.encode(accountId));
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  return `${OAUTH_FLOW_TOKEN_PREFIX}${userPart}.${base64UrlEncode(randomBytes)}`;
}

export function parseOAuthFlowToken(token: string): ParsedFlowToken | null {
  if (!token.startsWith(OAUTH_FLOW_TOKEN_PREFIX)) return null;
  const rest = token.slice(OAUTH_FLOW_TOKEN_PREFIX.length);
  const parts = rest.split(".");
  if (parts.length !== 2) return null;
  const [userPart, secretPart] = parts;
  if (!userPart || !secretPart) return null;
  if (!BASE64URL_RE.test(userPart) || !BASE64URL_RE.test(secretPart)) return null;

  try {
    const secretBytes = base64UrlDecode(secretPart);
    if (secretBytes.byteLength !== 32) return null;
    const accountId = decoder.decode(base64UrlDecode(userPart));
    if (!accountId || accountId.length > 256 || /[\r\n\0]/.test(accountId)) {
      return null;
    }
    return { accountId, fullToken: token };
  } catch {
    return null;
  }
}

export function generateFlowCookieNonce(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export function generatePkceVerifier(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function computePkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

export function buildOAuthFlowCookie(nonce: string, isHttps: boolean): string {
  const maxAge = Math.floor(OAUTH_FLOW_TTL_MS / 1000);
  const secure = isHttps ? "; Secure" : "";
  return `${OAUTH_FLOW_COOKIE_NAME}=${nonce}; HttpOnly; Path=/auth/mcp; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function clearOAuthFlowCookie(isHttps: boolean): string {
  const secure = isHttps ? "; Secure" : "";
  return `${OAUTH_FLOW_COOKIE_NAME}=; HttpOnly; Path=/auth/mcp; SameSite=Lax; Max-Age=0${secure}`;
}

export function readCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

export async function sealFlowState(
  payload: SealedOAuthStatePayload,
  masterKeyMaterial: string,
): Promise<string> {
  return sealOAuthState(
    {
      v: payload.v,
      accountId: payload.accountId,
      serverName: payload.serverName,
      flowHash: payload.flowHash,
      nonceHash: payload.nonceHash,
      exp: payload.exp,
    },
    masterKeyMaterial,
  );
}

export async function unsealFlowState(
  sealed: string,
  masterKeyMaterial: string,
  nowMs = Date.now(),
): Promise<SealedOAuthStatePayload | null> {
  const decoded = await unsealOAuthState(sealed, masterKeyMaterial);
  if (!decoded) return null;
  if (
    decoded.v !== 1 ||
    typeof decoded.accountId !== "string" ||
    typeof decoded.serverName !== "string" ||
    typeof decoded.flowHash !== "string" ||
    typeof decoded.nonceHash !== "string" ||
    typeof decoded.exp !== "number"
  ) {
    return null;
  }
  if (decoded.exp <= nowMs) {
    return null;
  }
  return {
    v: 1,
    accountId: decoded.accountId,
    serverName: decoded.serverName,
    flowHash: decoded.flowHash,
    nonceHash: decoded.nonceHash,
    exp: decoded.exp,
  };
}

export async function verifyFlowCookieMatchesState(
  cookieNonce: string | null,
  expectedNonceHash: string,
): Promise<boolean> {
  if (!cookieNonce || cookieNonce.length === 0) return false;
  const computed = await sha256Hex(cookieNonce);
  return timingSafeEqualHex(computed, expectedNonceHash);
}

export function buildOAuthCallbackUrl(origin: string): string {
  return `${origin}/auth/mcp/callback`;
}

export function buildOAuthStartUrl(origin: string, flowToken: string): string {
  return `${origin}/auth/mcp/start?flow=${encodeURIComponent(flowToken)}`;
}

/**
 * Return the HTTPS URL of this origin's OAuth Client ID Metadata Document (CIMD)
 * per draft-ietf-oauth-client-id-metadata-document and MCP 2025-11-25, or `null`
 * when the origin is not a publicly addressable HTTPS origin (e.g. local http/loopback).
 */
export function buildOAuthClientMetadataUrl(origin: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || isLoopbackHost(parsed.hostname)) {
    return null;
  }
  return `${parsed.origin}${OAUTH_CLIENT_METADATA_PATH}`;
}

/**
 * Build the public OAuth Client ID Metadata Document JSON payload served at
 * `GET /oauth/client.json` for a given origin.
 */
export function buildOAuthClientMetadataDocument(origin: string): OAuthClientMetadataDocument {
  const normalizedOrigin = new URL(origin).origin;
  return {
    client_id: `${normalizedOrigin}${OAUTH_CLIENT_METADATA_PATH}`,
    client_name: "mcpfs",
    client_uri: normalizedOrigin,
    redirect_uris: [buildOAuthCallbackUrl(normalizedOrigin)],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export interface ProtectedResourceMetadata {
  readonly resource: string | null;
  readonly authorizationServer: string | null;
  readonly scopes: readonly string[];
  readonly requiredScopes?: readonly string[];
}

/**
 * Probe RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource`)
 * without throwing. Returns non-null only when the server publishes a valid PRM document
 * advertising at least one HTTP(S) authorization server.
 *
 * Used for OAuth-protected MCP servers whose `initialize`/`tools/list` return HTTP 200
 * unauthenticated (e.g. Google Maps `https://mapstools.googleapis.com/mcp`) while tool
 * invocations require OAuth credentials.
 */
export async function probeProtectedResourceMetadata(
  serverUrl: string,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<ProtectedResourceMetadata | null> {
  let target: URL;
  try {
    target = new URL(serverUrl);
  } catch {
    return null;
  }
  const candidates = buildProtectedResourceCandidates(target, null);
  const doc = await fetchFirstMatchingJson(
    candidates,
    0,
    isValidProtectedResourceDocument,
    fetchImpl,
  );
  if (!doc) return null;
  const authServers = extractValidAuthServers(doc);
  if (authServers.length === 0) return null;
  const scopes = Array.isArray(doc.scopes_supported)
    ? doc.scopes_supported.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  return {
    resource: typeof doc.resource === "string" ? doc.resource : null,
    authorizationServer: authServers[0] ?? null,
    scopes,
  };
}

function isNonResourceMetaScope(scope: string): boolean {
  return scope === "offline_access";
}

/**
 * Return any required OAuth scopes missing from the token response's granted scopes.
 * If the authorization server omitted `scope` or returned an empty scope string
 * (`grantedScopes === undefined || grantedScopes.length === 0`), RFC 6749 §5.1
 * treats the granted scope as identical to the requested scope, so `[]` is returned.
 * Non-resource meta scopes such as `offline_access` (commonly omitted from token
 * responses even when a refresh token is issued) are not treated as missing.
 */
export function findMissingOAuthScopes(
  requiredScopes: readonly string[],
  grantedScopes: readonly string[] | undefined,
): string[] {
  if (requiredScopes.length === 0 || !grantedScopes || grantedScopes.length === 0) {
    return [];
  }
  const grantedSet = new Set(grantedScopes);
  return requiredScopes.filter(
    (scope) => !isNonResourceMetaScope(scope) && !grantedSet.has(scope),
  );
}

/**
 * Validate granted token scopes against discovered OAuth metadata:
 * - If the token endpoint omitted `scope` or returned `""`, returns `[]`.
 * - Every explicitly required scope (from `WWW-Authenticate` `scope="..."` challenges,
 *   excluding meta scopes like `offline_access`) must be granted.
 * - For informational RFC 9728 `scopes_supported` (which may advertise optional or
 *   tiered scopes), sign-in succeeds as long as at least one advertised non-meta
 *   scope was granted; if zero were granted (e.g. only `openid email` for Google Maps),
 *   returns those advertised scopes as missing.
 */
export function findMissingOAuthScopesForDiscovery(
  discovery: Pick<OAuthDiscovery, "scopes" | "requiredScopes">,
  grantedScopes: readonly string[] | undefined,
): string[] {
  if (!grantedScopes || grantedScopes.length === 0) {
    return [];
  }
  const explicitRequired = (discovery.requiredScopes ?? []).filter(
    (scope) => !isNonResourceMetaScope(scope),
  );
  if (explicitRequired.length > 0) {
    return findMissingOAuthScopes(explicitRequired, grantedScopes);
  }
  const advertised = discovery.scopes.filter((scope) => !isNonResourceMetaScope(scope));
  if (advertised.length === 0) {
    return [];
  }
  const grantedSet = new Set(grantedScopes);
  if (advertised.some((scope) => grantedSet.has(scope))) {
    return [];
  }
  return advertised;
}

const GOOGLE_MAPS_TOOLS_HOST = "mapstools.googleapis.com";
const GOOGLE_MAPS_TOOLS_SCOPE_SUFFIX = "/auth/maps-platform.mapstools";

export const GOOGLE_MAPS_TOOLS_SCOPE = `https://www.googleapis.com${GOOGLE_MAPS_TOOLS_SCOPE_SUFFIX}`;

export function formatMissingScopeError(
  serverUrl: string,
  missingScopes: readonly string[],
): string {
  const scopeList = missingScopes.join(", ");
  let isGoogleMaps = missingScopes.some((s) => s.endsWith(GOOGLE_MAPS_TOOLS_SCOPE_SUFFIX));
  if (!isGoogleMaps) {
    try {
      isGoogleMaps = new URL(serverUrl).hostname.toLowerCase() === GOOGLE_MAPS_TOOLS_HOST;
    } catch {
      isGoogleMaps = false;
    }
  }
  const base = `Missing required OAuth scope(s): ${scopeList}. Re-authorize and approve all permissions.`;
  if (isGoogleMaps) {
    return `${base} Enable mapstools.googleapis.com + billing and allow this scope on your Google OAuth consent screen.`;
  }
  return base;
}

/**
 * Discover OAuth 2.1 metadata for a remote MCP server:
 * 1. RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource`)
 * 2. RFC 8414 Authorization Server Metadata (`/.well-known/oauth-authorization-server`)
 */
export async function discoverOAuthMetadata(
  serverUrl: string,
  wwwAuthenticate: string | null,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<OAuthDiscovery> {
  const target = new URL(serverUrl);
  const resourceMeta = await fetchProtectedResourceMetadata(target, wwwAuthenticate, fetchImpl);

  const resource = resourceMeta.resource ?? serverUrl;
  const authServerBase = resourceMeta.authorizationServer ?? target.origin;
  const asMeta = await fetchAuthServerMetadata(authServerBase, fetchImpl);

  const authEndpoint = validateHttpUrl(asMeta.authorization_endpoint, "authorization_endpoint");
  const tokenEndpoint = validateHttpUrl(asMeta.token_endpoint, "token_endpoint");
  const regEndpoint =
    typeof asMeta.registration_endpoint === "string"
      ? validateHttpUrl(asMeta.registration_endpoint, "registration_endpoint")
      : null;
  const clientIdMetadataDocumentSupported = asMeta.client_id_metadata_document_supported === true;

  if (
    Array.isArray(asMeta.code_challenge_methods_supported) &&
    !asMeta.code_challenge_methods_supported.includes("S256")
  ) {
    throw new OAuthError("Authorization server does not support PKCE S256");
  }

  const requiredScopes = resourceMeta.requiredScopes ?? [];
  return {
    resource,
    issuer: typeof asMeta.issuer === "string" ? asMeta.issuer : new URL(tokenEndpoint).origin,
    authorizationEndpoint: authEndpoint,
    tokenEndpoint,
    registrationEndpoint: regEndpoint,
    clientIdMetadataDocumentSupported,
    scopes: resourceMeta.scopes,
    ...(requiredScopes.length > 0 ? { requiredScopes } : {}),
  };
}

/**
 * Resolve an OAuth client for an upstream MCP server following MCP 2025-11-25 precedence:
 * 1. Client ID Metadata Document (CIMD) when advertised by the AS and `selfOrigin` is HTTPS non-loopback.
 * 2. RFC 7591 Dynamic Client Registration when `registrationEndpoint` is advertised.
 * 3. `null` so callers can transition cleanly to `needs_client`.
 */
export async function resolveOAuthClientForDiscovery(
  discovery: OAuthDiscovery,
  selfOrigin: string,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<OAuthClient | null> {
  if (discovery.clientIdMetadataDocumentSupported === true) {
    const metadataUrl = buildOAuthClientMetadataUrl(selfOrigin);
    if (metadataUrl) {
      return { clientId: metadataUrl, clientSecret: null };
    }
  }
  if (discovery.registrationEndpoint) {
    return registerOAuthClient(discovery, buildOAuthCallbackUrl(selfOrigin), fetchImpl);
  }
  return null;
}

/**
 * Attempt RFC 7591 Dynamic Client Registration.
 * Returns `null` when the server does not advertise a registration endpoint
 * or rejects registration so callers can transition cleanly to `needs_client`.
 */
export async function registerOAuthClient(
  discovery: OAuthDiscovery,
  callbackUrl: string,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<OAuthClient | null> {
  if (!discovery.registrationEndpoint) {
    return null;
  }
  let res: Response;
  try {
    res = await fetchImpl(discovery.registrationEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_name: "mcpfs",
        redirect_uris: [callbackUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
    });
  } catch {
    return null;
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return null;
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    return null;
  }

  if (!isRecord(parsed) || typeof parsed.client_id !== "string" || parsed.client_id.length === 0) {
    return null;
  }
  const clientSecret =
    typeof parsed.client_secret === "string" && parsed.client_secret.length > 0
      ? parsed.client_secret
      : null;
  return { clientId: parsed.client_id, clientSecret };
}

export function buildOAuthAuthorizationUrl(params: {
  readonly discovery: OAuthDiscovery;
  readonly client: OAuthClient;
  readonly callbackUrl: string;
  readonly codeChallenge: string;
  readonly state: string;
}): string {
  const url = new URL(params.discovery.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.client.clientId);
  url.searchParams.set("redirect_uri", params.callbackUrl);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  url.searchParams.set("resource", params.discovery.resource);
  if (params.discovery.scopes.length > 0) {
    url.searchParams.set("scope", params.discovery.scopes.join(" "));
  }
  // Google OAuth 2.0 only issues a refresh_token when access_type=offline is requested,
  // and prompt=consent ensures a refresh_token is returned even on re-authorization.
  if (url.hostname.toLowerCase() === "accounts.google.com") {
    if (!url.searchParams.has("access_type")) {
      url.searchParams.set("access_type", "offline");
    }
    if (!url.searchParams.has("prompt")) {
      url.searchParams.set("prompt", "consent");
    }
  }
  return url.toString();
}

export async function exchangeOAuthCode(params: {
  readonly discovery: OAuthDiscovery;
  readonly client: OAuthClient;
  readonly code: string;
  readonly codeVerifier: string;
  readonly callbackUrl: string;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: number;
}): Promise<OAuthGrant> {
  const form = new URLSearchParams();
  form.set("grant_type", "authorization_code");
  form.set("code", params.code);
  form.set("redirect_uri", params.callbackUrl);
  form.set("client_id", params.client.clientId);
  form.set("code_verifier", params.codeVerifier);
  form.set("resource", params.discovery.resource);
  if (params.client.clientSecret) {
    form.set("client_secret", params.client.clientSecret);
  }
  return requestTokenEndpoint({
    tokenEndpoint: params.discovery.tokenEndpoint,
    form,
    previousRefreshToken: null,
    fetchImpl: params.fetchImpl,
    nowMs: params.nowMs,
  });
}

export async function refreshOAuthToken(params: {
  readonly discovery: OAuthDiscovery;
  readonly client: OAuthClient;
  readonly refreshToken: string;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: number;
}): Promise<OAuthGrant> {
  const form = new URLSearchParams();
  form.set("grant_type", "refresh_token");
  form.set("refresh_token", params.refreshToken);
  form.set("client_id", params.client.clientId);
  form.set("resource", params.discovery.resource);
  if (params.client.clientSecret) {
    form.set("client_secret", params.client.clientSecret);
  }
  return requestTokenEndpoint({
    tokenEndpoint: params.discovery.tokenEndpoint,
    form,
    previousRefreshToken: params.refreshToken,
    fetchImpl: params.fetchImpl,
    nowMs: params.nowMs,
  });
}

export function parseStoredDiscovery(rawJson: string | null): OAuthDiscovery | null {
  if (!rawJson) return null;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (
      !isRecord(parsed) ||
      typeof parsed.resource !== "string" ||
      typeof parsed.issuer !== "string" ||
      typeof parsed.authorizationEndpoint !== "string" ||
      typeof parsed.tokenEndpoint !== "string"
    ) {
      return null;
    }
    const scopes = Array.isArray(parsed.scopes)
      ? parsed.scopes.filter((s): s is string => typeof s === "string")
      : [];
    const requiredScopes = Array.isArray(parsed.requiredScopes)
      ? parsed.requiredScopes.filter((s): s is string => typeof s === "string" && s.length > 0)
      : [];
    return {
      resource: parsed.resource,
      issuer: parsed.issuer,
      authorizationEndpoint: parsed.authorizationEndpoint,
      tokenEndpoint: parsed.tokenEndpoint,
      registrationEndpoint:
        typeof parsed.registrationEndpoint === "string" ? parsed.registrationEndpoint : null,
      clientIdMetadataDocumentSupported: parsed.clientIdMetadataDocumentSupported === true,
      scopes,
      ...(requiredScopes.length > 0 ? { requiredScopes } : {}),
    };
  } catch {
    return null;
  }
}

export function parseDecryptedOAuthClient(raw: unknown): OAuthClient | null {
  if (!isRecord(raw) || typeof raw.clientId !== "string" || raw.clientId.length === 0) {
    return null;
  }
  return {
    clientId: raw.clientId,
    clientSecret: typeof raw.clientSecret === "string" ? raw.clientSecret : null,
  };
}

export function parseDecryptedOAuthGrant(raw: unknown): OAuthGrant | null {
  if (!isRecord(raw) || typeof raw.accessToken !== "string" || raw.accessToken.length === 0) {
    return null;
  }
  const grantedScopes = Array.isArray(raw.grantedScopes)
    ? raw.grantedScopes.filter((s): s is string => typeof s === "string" && s.length > 0)
    : undefined;
  return {
    accessToken: raw.accessToken,
    refreshToken: typeof raw.refreshToken === "string" ? raw.refreshToken : null,
    expiresAtMs: typeof raw.expiresAtMs === "number" ? raw.expiresAtMs : null,
    ...(grantedScopes !== undefined ? { grantedScopes } : {}),
  };
}

const SAFE_CDN_LOGO_URL_RE = /^https:\/\/cdn\.mcpfs\.xyz\/logos\/[a-z0-9][a-z0-9._-]{0,127}\.(?:png|svg|webp|jpg|ico)$/;
const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export interface OAuthResultServerLogo {
  readonly label: string;
  readonly logoUrl?: string;
  readonly color?: string;
}

function renderOAuthServerLogoHtml(logo: OAuthResultServerLogo): string {
  const safeLabel = escapeHtml(logo.label);
  if (logo.logoUrl && SAFE_CDN_LOGO_URL_RE.test(logo.logoUrl)) {
    return `<div class="hero"><div class="server-logo server-logo-img" role="img" aria-label="${safeLabel}"><img src="${escapeHtml(logo.logoUrl)}" width="40" height="40" alt="" /></div></div>`;
  }
  const bgStyle =
    logo.color && SAFE_HEX_COLOR_RE.test(logo.color)
      ? ` style="background:${logo.color};color:#ffffff;border-color:transparent"`
      : "";
  const monogram = escapeHtml(logo.label.trim().slice(0, 2).toUpperCase() || "MC");
  return `<div class="hero"><div class="server-logo server-logo-badge" role="img" aria-label="${safeLabel}"${bgStyle}><span>${monogram}</span></div></div>`;
}

export function renderOAuthResultHtml(params: {
  readonly ok: boolean;
  readonly title: string;
  readonly message: string;
  readonly serverLogo?: OAuthResultServerLogo;
}): string {
  const safeTitle = escapeHtml(params.title);
  const safeMessage = escapeHtml(params.message);
  const pillClass = params.ok ? "pill ok" : "pill err";
  const pillText = params.ok ? "Connected" : "Connection failed";
  const hasLogo = params.serverLogo !== undefined;
  const heroHtml = params.serverLogo ? renderOAuthServerLogoHtml(params.serverLogo) : "";
  const bodyClass = hasLogo ? "body-centered" : "";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${safeTitle} · mcpfs</title>
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <style>
      :root {
        --bg: #fafafa;
        --surface: #ffffff;
        --surface-2: #f4f4f5;
        --ink: #09090b;
        --ink-2: #52525b;
        --hair: rgba(9, 9, 11, 0.1);
        --accent: #188c7b;
        --primary: #09090b;
        --primary-ink: #ffffff;
        --ok: #15803d;
        --ok-bg: rgba(22, 163, 74, 0.1);
        --err: #b91c1c;
        --err-bg: rgba(220, 38, 38, 0.1);
        color-scheme: light;
        font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      @media (prefers-color-scheme: dark) {
        :root:not([data-theme="light"]) {
          --bg: #09090b;
          --surface: #111114;
          --surface-2: #18181b;
          --ink: #fafafa;
          --ink-2: #a1a1aa;
          --hair: rgba(255, 255, 255, 0.1);
          --accent: #4ecbb9;
          --primary: #fafafa;
          --primary-ink: #09090b;
          --ok: #4ade80;
          --ok-bg: rgba(34, 197, 94, 0.14);
          --err: #f87171;
          --err-bg: rgba(239, 68, 68, 0.16);
          color-scheme: dark;
        }
      }
      :root[data-theme="dark"] {
        --bg: #09090b;
        --surface: #111114;
        --surface-2: #18181b;
        --ink: #fafafa;
        --ink-2: #a1a1aa;
        --hair: rgba(255, 255, 255, 0.1);
        --accent: #4ecbb9;
        --primary: #fafafa;
        --primary-ink: #09090b;
        --ok: #4ade80;
        --ok-bg: rgba(34, 197, 94, 0.14);
        --err: #f87171;
        --err-bg: rgba(239, 68, 68, 0.16);
        color-scheme: dark;
      }
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; background: var(--bg); color: var(--ink); -webkit-font-smoothing: antialiased; }
      main { width: 100%; max-width: 400px; padding: 26px; background: var(--surface); border: 1px solid var(--hair); border-radius: 12px; }
      .top { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 18px; }
      .brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px; letter-spacing: -0.02em; }
      .brand img { width: 22px; height: 22px; border-radius: 5px; display: block; }
      .pill { display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 500; }
      .pill.ok { background: var(--ok-bg); color: var(--ok); }
      .pill.err { background: var(--err-bg); color: var(--err); }
      .hero { display: flex; justify-content: center; margin: 12px 0 18px; }
      .server-logo { width: 64px; height: 64px; border-radius: 16px; display: grid; place-items: center; border: 1px solid var(--hair); box-shadow: 0 2px 10px rgba(0, 0, 0, 0.06); overflow: hidden; }
      .server-logo-img { background: #ffffff; padding: 10px; }
      .server-logo-img img { width: 100%; height: 100%; object-fit: contain; display: block; }
      .server-logo-badge { background: var(--surface-2); color: var(--ink); font-size: 20px; font-weight: 600; letter-spacing: -0.02em; }
      .server-logo-badge svg { width: 28px; height: 28px; display: block; }
      .body-centered { text-align: center; }
      h1 { margin: 0 0 8px; font-size: 19px; font-weight: 600; letter-spacing: -0.025em; }
      p { margin: 0 0 22px; color: var(--ink-2); font-size: 13.5px; line-height: 1.5; }
      .cta { display: inline-flex; align-items: center; justify-content: center; width: 100%; height: 36px; border-radius: 8px; background: var(--primary); color: var(--primary-ink); text-decoration: none; font-size: 13px; font-weight: 500; }
      .cta:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    </style>
  </head>
  <body>
    <main>
      <div class="top">
        <div class="brand"><img src="/favicon.svg" width="22" height="22" alt="" /><span>mcpfs</span></div>
        <span class="${pillClass}">${pillText}</span>
      </div>
      <div class="${bodyClass}">
        ${heroHtml}
        <h1>${safeTitle}</h1>
        <p>${safeMessage}</p>
      </div>
      <a class="cta" href="/mcp_servers">Return to mcpfs</a>
    </main>
  </body>
</html>`;
}

function parseWwwAuthenticateScopes(wwwAuthenticate: string | null): string[] {
  if (!wwwAuthenticate) return [];
  const raw = /\bscope="([^"]+)"/i.exec(wwwAuthenticate)?.[1];
  if (!raw) return [];
  return raw
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function mergeScopes(
  primary: readonly string[],
  secondary: readonly string[],
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of [...primary, ...secondary]) {
    if (s.length > 0 && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function buildProtectedResourceCandidates(
  target: URL,
  wwwAuthenticate: string | null,
): string[] {
  const candidates: string[] = [];
  const hinted = /resource_metadata="([^"]+)"/.exec(wwwAuthenticate ?? "")?.[1];
  if (hinted) {
    try {
      const resolved = new URL(hinted, target);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        candidates.push(resolved.toString());
      }
    } catch {
      // Ignore malformed hint and fall back to well-known paths.
    }
  }
  const cleanPath = target.pathname.replace(/\/+$/, "");
  if (cleanPath && cleanPath !== "/") {
    candidates.push(`${target.origin}/.well-known/oauth-protected-resource${cleanPath}`);
  }
  candidates.push(`${target.origin}/.well-known/oauth-protected-resource`);
  return candidates;
}

function extractValidAuthServers(doc: Record<string, unknown>): string[] {
  if (!Array.isArray(doc.authorization_servers)) return [];
  const valid: string[] = [];
  for (const item of doc.authorization_servers) {
    if (typeof item !== "string") continue;
    try {
      const parsed = new URL(item);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.username === "" &&
        parsed.password === ""
      ) {
        valid.push(item);
      }
    } catch {
      // Ignore malformed authorization_servers entries.
    }
  }
  return valid;
}

function isValidProtectedResourceDocument(doc: Record<string, unknown>): boolean {
  return extractValidAuthServers(doc).length > 0;
}

async function fetchProtectedResourceMetadata(
  target: URL,
  wwwAuthenticate: string | null,
  fetchImpl: FetchLike,
): Promise<ProtectedResourceMetadata> {
  const candidates = buildProtectedResourceCandidates(target, wwwAuthenticate);
  const challengeScopes = parseWwwAuthenticateScopes(wwwAuthenticate);

  const doc = await fetchFirstMatchingJson(candidates, 0, () => true, fetchImpl);
  if (!doc) {
    return {
      resource: null,
      authorizationServer: null,
      scopes: challengeScopes,
      ...(challengeScopes.length > 0 ? { requiredScopes: challengeScopes } : {}),
    };
  }
  const authServers = Array.isArray(doc.authorization_servers)
    ? doc.authorization_servers.filter((s): s is string => typeof s === "string")
    : [];
  const prmScopes = Array.isArray(doc.scopes_supported)
    ? doc.scopes_supported.filter((s): s is string => typeof s === "string")
    : [];
  return {
    resource: typeof doc.resource === "string" ? doc.resource : null,
    authorizationServer: authServers[0] ?? null,
    scopes: mergeScopes(prmScopes, challengeScopes),
    ...(challengeScopes.length > 0 ? { requiredScopes: challengeScopes } : {}),
  };
}

async function fetchAuthServerMetadata(
  authServerBase: string,
  fetchImpl: FetchLike,
): Promise<Record<string, unknown>> {
  const baseUrl = new URL(authServerBase);
  const pathSuffix = baseUrl.pathname.replace(/\/+$/, "");
  const candidates = [
    ...(pathSuffix && pathSuffix !== "/"
      ? [
          `${baseUrl.origin}/.well-known/oauth-authorization-server${pathSuffix}`,
          `${baseUrl.origin}/.well-known/openid-configuration${pathSuffix}`,
        ]
      : []),
    `${baseUrl.origin}/.well-known/oauth-authorization-server`,
    `${baseUrl.origin}/.well-known/openid-configuration`,
  ];

  const doc = await fetchFirstMatchingJson(
    candidates,
    0,
    (candidate) =>
      typeof candidate.authorization_endpoint === "string" &&
      typeof candidate.token_endpoint === "string",
    fetchImpl,
  );
  if (!doc) {
    throw new OAuthError("Upstream MCP server publishes no usable OAuth authorization server metadata. Check the provider's OAuth setup or use its API key if supported. An upstream firewall may block cloud-hosted metadata requests.");
  }
  return doc;
}

async function fetchFirstMatchingJson(
  urls: readonly string[],
  index: number,
  predicate: (doc: Record<string, unknown>) => boolean,
  fetchImpl: FetchLike,
): Promise<Record<string, unknown> | null> {
  const url = urls[index];
  if (!url) return null;
  const doc = await fetchJsonNoRedirect(url, fetchImpl);
  if (doc && predicate(doc)) {
    return doc;
  }
  return fetchFirstMatchingJson(urls, index + 1, predicate, fetchImpl);
}

async function fetchJsonNoRedirect(
  url: string,
  fetchImpl: FetchLike,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const parsed: unknown = await res.json();
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function requestTokenEndpoint(params: {
  readonly tokenEndpoint: string;
  readonly form: URLSearchParams;
  readonly previousRefreshToken: string | null;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: number;
}): Promise<OAuthGrant> {
  const fetcher = params.fetchImpl ?? ((input, init) => fetch(input, init));
  const nowMs = params.nowMs ?? Date.now();
  const res = await fetcher(params.tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: params.form.toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS),
  });

  if (res.status >= 400 && res.status < 500) {
    await res.body?.cancel().catch(() => {});
    throw new OAuthGrantRefusedError(`OAuth token endpoint refused request (HTTP ${res.status})`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new OAuthError(`OAuth token endpoint failed (HTTP ${res.status})`);
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new OAuthError("OAuth token endpoint returned malformed JSON");
  }

  if (!isRecord(parsed) || typeof parsed.access_token !== "string" || parsed.access_token.length === 0) {
    throw new OAuthError("OAuth token endpoint response missing access_token");
  }

  const refreshToken =
    typeof parsed.refresh_token === "string" && parsed.refresh_token.length > 0
      ? parsed.refresh_token
      : params.previousRefreshToken;
  const expiresAtMs =
    typeof parsed.expires_in === "number" && Number.isFinite(parsed.expires_in) && parsed.expires_in > 0
      ? nowMs + Math.floor(parsed.expires_in * 1000)
      : null;
  const parsedScopes =
    typeof parsed.scope === "string"
      ? parsed.scope
          .split(/\s+/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : [];
  const grantedScopes = parsedScopes.length > 0 ? parsedScopes : undefined;

  return {
    accessToken: parsed.access_token,
    refreshToken,
    expiresAtMs,
    ...(grantedScopes !== undefined ? { grantedScopes } : {}),
  };
}

function validateHttpUrl(raw: unknown, field: string): string {
  if (typeof raw !== "string") {
    throw new OAuthError(`OAuth metadata missing valid ${field}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new OAuthError(`OAuth metadata has invalid URL for ${field}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new OAuthError(`OAuth metadata ${field} must use http or https`);
  }
  return parsed.toString();
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
