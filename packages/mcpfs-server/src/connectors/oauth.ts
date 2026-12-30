import type { FetchLike } from "../mcp-client.js";
import {
  OAUTH_FLOW_TTL_MS,
  OAuthError,
  OAuthGrantRefusedError,
  type OAuthClient,
  type OAuthGrant,
} from "../mcp-oauth.js";
import { isRecord } from "../types.js";
import { requiredGoogleScope } from "./google-consent.js";
import { validatePublicHttpsUrl } from "./http.js";
import type { ConnectorOAuthTemplateConfig, StoredConnectorConfig } from "./types.js";

export const CONNECTOR_OAUTH_COOKIE_NAME = "mcpfs_connector_oauth_flow";
const OAUTH_TOKEN_TIMEOUT_MS = 15_000;

export function buildConnectorOAuthStartUrl(origin: string, flowToken: string): string {
  return `${origin}/api/auth/connector/start?flow=${encodeURIComponent(flowToken)}`;
}

export function buildConnectorOAuthCallbackUrl(origin: string): string {
  return `${origin}/api/auth/connector/callback`;
}

export function buildConnectorOAuthFlowCookie(nonce: string, isHttps: boolean): string {
  const maxAge = Math.floor(OAUTH_FLOW_TTL_MS / 1000);
  const secure = isHttps ? "; Secure" : "";
  return `${CONNECTOR_OAUTH_COOKIE_NAME}=${nonce}; HttpOnly; Path=/api/auth/connector; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function clearConnectorOAuthFlowCookie(isHttps: boolean): string {
  const secure = isHttps ? "; Secure" : "";
  return `${CONNECTOR_OAUTH_COOKIE_NAME}=; HttpOnly; Path=/api/auth/connector; SameSite=Lax; Max-Age=0${secure}`;
}

/**
 * Look up optional Worker env vars for a built-in OAuth template (e.g. `OAUTH_GOOGLE_CLIENT_ID`).
 * Returns `null` if not set so the UI falls back smoothly to user-provided credentials.
 */
export function resolveEnvOAuthClient(
  env: unknown,
  oauthConfig: Pick<ConnectorOAuthTemplateConfig, "envClientIdKey" | "envClientSecretKey">,
): OAuthClient | null {
  if (!isRecord(env)) return null;
  const rawId = env[oauthConfig.envClientIdKey];
  if (typeof rawId !== "string" || rawId.trim().length === 0) return null;
  const rawSecret = env[oauthConfig.envClientSecretKey];
  const clientSecret =
    typeof rawSecret === "string" && rawSecret.trim().length > 0 ? rawSecret.trim() : null;
  return { clientId: rawId.trim(), clientSecret };
}

export function buildConnectorAuthorizationUrl(params: {
  readonly config: StoredConnectorConfig;
  readonly client: OAuthClient;
  readonly callbackUrl: string;
  readonly codeChallenge: string;
  readonly state: string;
}): string {
  if (!params.config.authorizeUrl) {
    throw new OAuthError("Connector is missing authorizeUrl");
  }
  const url = validatePublicHttpsUrl(params.config.authorizeUrl, "authorizeUrl");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.client.clientId);
  url.searchParams.set("redirect_uri", params.callbackUrl);
  url.searchParams.set("state", params.state);

  const scopes = params.config.scopes ?? [];
  if (scopes.length > 0) {
    url.searchParams.set("scope", scopes.join(params.config.scopeSeparator ?? " "));
  }
  if (params.config.authorizeParams) {
    for (const [k, v] of Object.entries(params.config.authorizeParams)) {
      url.searchParams.set(k, v);
    }
  }
  // Old configurations and generic authorizeParams must not broaden preset consent.
  const requiredScope = requiredGoogleScope(params.config);
  if (requiredScope) url.searchParams.set("scope", requiredScope);
  if (params.config.pkce !== false) {
    url.searchParams.set("code_challenge", params.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  return url.toString();
}

export async function exchangeConnectorOAuthCode(params: {
  readonly config: StoredConnectorConfig;
  readonly client: OAuthClient;
  readonly code: string;
  readonly requestedScope?: string | null;
  readonly codeVerifier: string;
  readonly callbackUrl: string;
  readonly adaptTokenResponse?: (response: Response) => Promise<Response>;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: number;
}): Promise<OAuthGrant> {
  if (!params.config.tokenUrl) {
    throw new OAuthError("Connector is missing tokenUrl");
  }
  const tokenUrl = validatePublicHttpsUrl(params.config.tokenUrl, "tokenUrl").toString();
  const form = new URLSearchParams();
  form.set("grant_type", "authorization_code");
  form.set("code", params.code);
  form.set("redirect_uri", params.callbackUrl);
  if (params.config.pkce !== false) {
    form.set("code_verifier", params.codeVerifier);
  }

  return requestConnectorTokenEndpoint({
    tokenUrl,
    client: params.client,
    tokenAuth: params.config.tokenAuth ?? "body",
    form,
    previousRefreshToken: null,
    impliedScopes: params.requestedScope ? [params.requestedScope] : undefined,
    ...(params.adaptTokenResponse ? { adaptTokenResponse: params.adaptTokenResponse } : {}),
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
  });
}

export async function refreshConnectorOAuthToken(params: {
  readonly config: StoredConnectorConfig;
  readonly client: OAuthClient;
  readonly refreshToken: string;
  readonly previousScopes?: readonly string[];
  readonly adaptTokenResponse?: (response: Response) => Promise<Response>;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: number;
}): Promise<OAuthGrant> {
  if (!params.config.tokenUrl) {
    throw new OAuthError("Connector is missing tokenUrl");
  }
  const tokenUrl = validatePublicHttpsUrl(params.config.tokenUrl, "tokenUrl").toString();
  const form = new URLSearchParams();
  form.set("grant_type", "refresh_token");
  form.set("refresh_token", params.refreshToken);

  return requestConnectorTokenEndpoint({
    tokenUrl,
    client: params.client,
    tokenAuth: params.config.tokenAuth ?? "body",
    form,
    previousRefreshToken: params.refreshToken,
    impliedScopes: params.previousScopes,
    ...(params.adaptTokenResponse ? { adaptTokenResponse: params.adaptTokenResponse } : {}),
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
  });
}

// RFC 6749 §3.3: one ASCII space between nonempty printable tokens; no quote or backslash.
function parseGrantedScopes(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const scopes = value.split(" ");
  return scopes.every(scope => scope.length > 0 && !/[^\x21\x23-\x5b\x5d-\x7e]/.test(scope)) ? scopes : [];
}

async function requestConnectorTokenEndpoint(params: {
  readonly tokenUrl: string;
  readonly client: OAuthClient;
  readonly tokenAuth: "body" | "basic";
  readonly form: URLSearchParams;
  readonly previousRefreshToken: string | null;
  readonly impliedScopes: readonly string[] | undefined;
  readonly adaptTokenResponse?: (response: Response) => Promise<Response>;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: number;
}): Promise<OAuthGrant> {
  const fetcher = params.fetchImpl ?? ((input, init) => fetch(input, init));
  const nowMs = params.nowMs ?? Date.now();
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    "User-Agent": "mcpfs/1.0 (https://mcpfs.xyz)",
  };

  if (params.tokenAuth === "basic" && params.client.clientSecret) {
    headers.Authorization = `Basic ${btoa(`${params.client.clientId}:${params.client.clientSecret}`)}`;
  } else {
    params.form.set("client_id", params.client.clientId);
    if (params.client.clientSecret) {
      params.form.set("client_secret", params.client.clientSecret);
    }
  }

  const rawRes = await fetcher(params.tokenUrl, {
    method: "POST",
    headers,
    body: params.form.toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(OAUTH_TOKEN_TIMEOUT_MS),
  });

  const res = params.adaptTokenResponse ? await params.adaptTokenResponse(rawRes) : rawRes;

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

  // RFC 6749: omission means unchanged; an explicit empty or malformed value proves nothing.
  const grantedScopes = parsed.scope === undefined ? params.impliedScopes
    : parseGrantedScopes(parsed.scope);
  return {
    ...(grantedScopes ? { grantedScopes } : {}),
    accessToken: parsed.access_token,
    refreshToken,
    expiresAtMs,
  };
}
