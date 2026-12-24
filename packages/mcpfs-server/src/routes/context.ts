import type { Context } from "hono";
import type { Account, DoResult } from "../account-do.js";
import type {
  ClaimUsernameResult,
  StartChallengeResult,
  VerifyChallengeResult,
} from "../account/identity/identity-do.js";
import type { AccountOwnerProfile } from "../account/identity/ownership.js";
import {
  ensureAccessUserSharded,
  type IdentityStub,
  type ShardedAuthDeps,
} from "../account/identity/sharded-auth.js";
import type { FlagshipEvaluator, WaitlistStub } from "../account/identity/waitlist.js";
import type { AnalyticsDatasetLike } from "../account/identity/analytics.js";
import type { RegisteredOAuthClient } from "../account/mcp-oauth-as.js";
import {
  applyThemeCookieToHtml,
  assertCookieCsrf,
  extractSessionRequestMeta,
  sanitizeWebReturnTo,
  SESSION_COOKIE_NAME,
  THEME_COOKIE_NAME,
} from "../account/web-auth.js";
import {
  authenticateControlPlane,
  extractBearerToken,
  isSessionScoped,
  tryAuthenticateCloudflareAccess,
  type ControlPlaneAuthEnv,
  type ControlPlaneIdentity,
} from "../auth.js";
import {
  DEFAULT_PUBLIC_DOMAIN,
  deriveBaseUsername,
  extractTenantSubdomain,
  isPublicDomainHost,
  resolvePublicDomain,
  type EmailSender,
} from "../email-auth.js";
import { McpRpcError } from "../mcp-client.js";
import { readCookieValue } from "../mcp-oauth.js";
import { isDeviceTokenFormat, parseDeviceToken } from "../secrets.js";
import { HttpError, parseValidName } from "../types.js";
import type { CdnBucket, EdgeCache, WaitUntilFn } from "./cdn.js";
import type { CodemodeLoader } from "../codemode-runner.js";

export const DEFAULT_APP_PATH = "/mcp_servers";

export type AccountStub = Pick<
  Account,
  | "login"
  | "verifyDeviceToken"
  | "listSessions"
  | "mcpOAuthCode"
  | "webHandoff"
  | "revokeSession"
  | "revokeAllSessions"
  | "bootstrap"
  | "listServers"
  | "upsertServer"
  | "deleteServer"
  | "setServerOAuthClient"
  | "prepareServerSignIn"
  | "getOAuthFlowStatus"
  | "openOAuthFlow"
  | "completeOAuthFlow"
  | "syncNow"
  | "enqueueSync"
  | "getSyncOperation"
  | "listWorkspaces"
  | "ensureWorkspace"
  | "deleteWorkspace"
  | "repoFiles"
  | "agents"
  | "providers"
  | "invokeTool"
  | "listAuditCalls"
  | "getAuditCall"
  | "queryToolCatalog"
> & {
  readonly fetch?: Account["fetch"];
  readonly ownership?: Account["ownership"];
  readonly oauthApps?: Account["oauthApps"];
  readonly getCompletedOAuthFlowOutcome?: Account["getCompletedOAuthFlowOutcome"];
  readonly invokeResource?: Account["invokeResource"];
  readonly invokeUpload?: Account["invokeUpload"];
};

export interface DirectoryStub {
  createChallenge(rawEmail: string): Promise<DoResult<StartChallengeResult>>;
  verifyChallenge(rawEmail: string, rawCode: string): Promise<DoResult<VerifyChallengeResult>>;
  claimUsername(rawClaimToken: string, rawUsername: string): Promise<DoResult<ClaimUsernameResult>>;
  registerOAuthClient(rawInput: unknown): Promise<DoResult<RegisteredOAuthClient>>;
  getOAuthClient(clientId: string): Promise<RegisteredOAuthClient | null>;
  getAccountProfile?(username: string): Promise<AccountOwnerProfile | null>;
}

export type AccountStubResolver = (userId: string) => AccountStub;
export type DirectoryStubResolver = () => DirectoryStub;
export type IdentityStubResolver = (normalizedEmail: string) => IdentityStub;
export type WaitlistStubResolver = () => WaitlistStub;

export interface AssetsFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface WorkerRuntimeOptions {
  readonly resolveIdentityStub?: IdentityStubResolver;
  readonly resolveDirectoryStub?: DirectoryStubResolver;
  readonly resolveWaitlistStub?: WaitlistStubResolver;
  readonly flags?: FlagshipEvaluator;
  readonly analytics?: AnalyticsDatasetLike;
  readonly masterKey?: string;
  readonly emailSender?: EmailSender;
  readonly assets?: AssetsFetcher;
  readonly connectorEnv?: Readonly<Record<string, string | undefined>>;
  readonly cdn?: CdnBucket;
  readonly cache?: EdgeCache;
  readonly waitUntil?: WaitUntilFn;
  readonly loader?: CodemodeLoader;
}

export interface AuthenticatedContext {
  readonly userId: string;
  readonly authMode: "device-token" | "web-cookie" | "cloudflare-access" | "bearer" | "local-dev";
  readonly deviceId?: string;
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
  readonly stub: AccountStub;
}

export interface McpfsAppVariables {
  authEnv: ControlPlaneAuthEnv;
  resolveAccountStub: AccountStubResolver;
  runtimeOptions: WorkerRuntimeOptions | undefined;
  reqUrl: URL;
}

export type McpfsAppEnv = {
  Variables: McpfsAppVariables;
};

export type McpfsContext = Context<McpfsAppEnv>;

export function isBrowserWebAuthMode(
  authMode: AuthenticatedContext["authMode"],
): boolean {
  return authMode === "web-cookie" || authMode === "cloudflare-access";
}

export function assertUnscopedDeviceSession(auth: AuthenticatedContext): void {
  if (isSessionScoped(auth)) {
    throw new HttpError(
      403,
      "Scoped device session is not allowed to perform administrative actions",
      undefined,
      "scoped_session_forbidden",
    );
  }
}

export function assertSubdomainMatchesUser(
  hostname: string,
  userId: string,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): void {
  const tenantSubdomain = extractTenantSubdomain(hostname, publicDomain);
  if (tenantSubdomain !== null && tenantSubdomain !== userId) {
    throw new HttpError(
      403,
      `Forbidden: authenticated user "${userId}" does not match subdomain "${tenantSubdomain}"`,
    );
  }
}

export async function authenticateDeviceToken(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): Promise<AuthenticatedContext> {
  const bearer = extractBearerToken(request);
  if (!bearer) {
    throw new HttpError(401, "Missing mcpfs device token");
  }
  const parsed = parseDeviceToken(bearer);
  if (!parsed) {
    throw new HttpError(401, "Invalid mcpfs device token format");
  }
  const stub = resolveAccountStub(parsed.userId);
  const meta = extractSessionRequestMeta(request);
  const verified = await stub.verifyDeviceToken(parsed.fullToken, meta);
  if (!verified) {
    throw new HttpError(401, "Invalid, expired, or revoked mcpfs device token");
  }
  assertSubdomainMatchesUser(url.hostname, verified.userId, publicDomain);
  return {
    userId: verified.userId,
    authMode: "device-token",
    deviceId: verified.deviceId,
    ...(verified.allowedServers !== undefined ? { allowedServers: verified.allowedServers } : {}),
    ...(verified.allowedSkills !== undefined ? { allowedSkills: verified.allowedSkills } : {}),
    ...(verified.allowedWorkspaces !== undefined ? { allowedWorkspaces: verified.allowedWorkspaces } : {}),
    stub,
  };
}

export async function authenticateWebCookie(
  request: Request,
  cookieToken: string,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): Promise<AuthenticatedContext> {
  assertCookieCsrf(request, url);
  const parsed = parseDeviceToken(cookieToken);
  if (!parsed) {
    throw new HttpError(401, "Invalid web session cookie");
  }
  const stub = resolveAccountStub(parsed.userId);
  const meta = extractSessionRequestMeta(request);
  const verified = await stub.verifyDeviceToken(parsed.fullToken, meta);
  if (!verified) {
    throw new HttpError(401, "Invalid, expired, or revoked web session");
  }
  assertSubdomainMatchesUser(url.hostname, verified.userId, publicDomain);
  return {
    userId: verified.userId,
    authMode: "web-cookie",
    deviceId: verified.deviceId,
    ...(verified.allowedServers !== undefined ? { allowedServers: verified.allowedServers } : {}),
    ...(verified.allowedSkills !== undefined ? { allowedSkills: verified.allowedSkills } : {}),
    ...(verified.allowedWorkspaces !== undefined ? { allowedWorkspaces: verified.allowedWorkspaces } : {}),
    stub,
  };
}

const MUTATING_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function assertAccessCsrf(request: Request, url: URL): void {
  const origin = request.headers.get("Origin")?.trim();
  if (origin && origin !== url.origin) {
    throw new HttpError(403, "Cross-origin request blocked (CSRF protection)");
  }
  if (!MUTATING_HTTP_METHODS.has(request.method.toUpperCase())) return;

  const secFetchSite = request.headers.get("Sec-Fetch-Site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    throw new HttpError(403, "Cross-site mutation blocked (CSRF protection)");
  }

  let refererSameOrigin = false;
  const referer = request.headers.get("Referer")?.trim();
  if (referer) {
    let refererOrigin: string;
    try {
      refererOrigin = new URL(referer).origin;
    } catch {
      throw new HttpError(403, "Invalid Referer header (CSRF protection)");
    }
    if (refererOrigin !== url.origin) {
      throw new HttpError(403, "Cross-origin Referer blocked (CSRF protection)");
    }
    refererSameOrigin = true;
  }

  // When a browser carries the Cloudflare Access CF_Authorization cookie on a mutating
  // request, require at least one positive same-origin proof so stripped-header cross-site
  // form POSTs cannot forge mutations (while non-browser CLI JWT calls without cookies work).
  const hasAccessCookie = Boolean(readCookieValue(request.headers.get("Cookie"), "CF_Authorization"));
  if (hasAccessCookie) {
    const csrfHeader = request.headers.get("X-Mcpfs-Csrf")?.trim();
    const hasProof =
      origin === url.origin ||
      secFetchSite === "same-origin" ||
      csrfHeader === "1" ||
      refererSameOrigin;
    if (!hasProof) {
      throw new HttpError(
        403,
        "Missing same-origin Origin or X-Mcpfs-Csrf header (CSRF protection)",
      );
    }
  }
}

export async function resolveControlPlaneAccountIdentity(
  identity: ControlPlaneIdentity,
  resolveAccountStub: AccountStubResolver,
  options?: WorkerRuntimeOptions,
): Promise<{ readonly username: string; readonly email?: string }> {
  if (identity.authMode !== "cloudflare-access" || !identity.email || !options?.resolveIdentityStub) {
    return {
      username: identity.user,
      ...(identity.email ? { email: identity.email } : {}),
    };
  }
  const probeStub = resolveAccountStub(deriveBaseUsername(identity.email));
  if (typeof probeStub.ownership !== "function") {
    return { username: identity.user, email: identity.email };
  }
  const shardedDeps: ShardedAuthDeps = {
    resolveIdentity: options.resolveIdentityStub,
    resolveAccount: (username) => {
      const stub = resolveAccountStub(username);
      return {
        ownership: (action) => {
          if (!stub.ownership) {
            throw new HttpError(501, "Account ownership RPC is unavailable");
          }
          return stub.ownership(action);
        },
      };
    },
  };
  const resolved = await ensureAccessUserSharded(identity.email, shardedDeps);
  return { username: resolved.username, email: resolved.email };
}

async function tryAuthenticateAccessContext(
  request: Request,
  authEnv: ControlPlaneAuthEnv | undefined,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  publicDomain: string,
  options?: WorkerRuntimeOptions,
): Promise<(AuthenticatedContext & { readonly email?: string }) | null> {
  if (!authEnv) return null;
  const identity = await tryAuthenticateCloudflareAccess(request, authEnv);
  if (!identity) return null;
  assertAccessCsrf(request, url);
  const resolved = await resolveControlPlaneAccountIdentity(identity, resolveAccountStub, options);
  assertSubdomainMatchesUser(url.hostname, resolved.username, publicDomain);
  return {
    userId: resolved.username,
    authMode: "cloudflare-access",
    stub: resolveAccountStub(resolved.username),
    ...(resolved.email ? { email: resolved.email } : {}),
  };
}

export async function authenticateDeviceOrWebCookie(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
  authEnv?: ControlPlaneAuthEnv,
  options?: WorkerRuntimeOptions,
): Promise<AuthenticatedContext> {
  const bearer = extractBearerToken(request);
  if (bearer && isDeviceTokenFormat(bearer)) {
    return authenticateDeviceToken(request, url, resolveAccountStub, publicDomain);
  }
  const cookieToken = readCookieValue(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (cookieToken && isDeviceTokenFormat(cookieToken)) {
    return authenticateWebCookie(request, cookieToken, url, resolveAccountStub, publicDomain);
  }
  const accessAuth = await tryAuthenticateAccessContext(
    request,
    authEnv,
    url,
    resolveAccountStub,
    publicDomain,
    options,
  );
  if (accessAuth) {
    return accessAuth;
  }
  throw new HttpError(401, "Missing mcpfs device token or web session");
}

export async function authenticateDeviceOrControlPlane(
  request: Request,
  authEnv: ControlPlaneAuthEnv,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  options?: WorkerRuntimeOptions,
): Promise<AuthenticatedContext> {
  const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);
  const bearer = extractBearerToken(request);
  if (bearer && isDeviceTokenFormat(bearer)) {
    return authenticateDeviceToken(request, url, resolveAccountStub, publicDomain);
  }
  const cookieToken = readCookieValue(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (cookieToken && isDeviceTokenFormat(cookieToken)) {
    return authenticateWebCookie(request, cookieToken, url, resolveAccountStub, publicDomain);
  }
  const identity = await authenticateControlPlane(request, authEnv, url);
  if (identity.authMode === "cloudflare-access") {
    assertAccessCsrf(request, url);
  }
  const resolved = await resolveControlPlaneAccountIdentity(identity, resolveAccountStub, options);
  assertSubdomainMatchesUser(url.hostname, resolved.username, publicDomain);
  return {
    userId: resolved.username,
    authMode: identity.authMode,
    stub: resolveAccountStub(resolved.username),
  };
}

export function authenticateContextDeviceOrWebCookie(
  c: Context<McpfsAppEnv>,
): Promise<AuthenticatedContext> {
  const authEnv = c.get("authEnv");
  return authenticateDeviceOrWebCookie(
    c.req.raw,
    c.get("reqUrl"),
    c.get("resolveAccountStub"),
    resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN),
    authEnv,
    c.get("runtimeOptions"),
  );
}

export function authenticateContextDeviceOrControlPlane(
  c: Context<McpfsAppEnv>,
): Promise<AuthenticatedContext> {
  return authenticateDeviceOrControlPlane(
    c.req.raw,
    c.get("authEnv"),
    c.get("reqUrl"),
    c.get("resolveAccountStub"),
    c.get("runtimeOptions"),
  );
}

export async function readAuthenticatedWebCookie(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
  authEnv?: ControlPlaneAuthEnv,
  options?: WorkerRuntimeOptions,
): Promise<AuthenticatedContext | null> {
  const cookieToken = readCookieValue(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (cookieToken && isDeviceTokenFormat(cookieToken)) {
    const parsed = parseDeviceToken(cookieToken);
    if (!parsed) return null;
    const tenant = extractTenantSubdomain(url.hostname, publicDomain);
    if (tenant !== null && tenant !== parsed.userId) return null;
    const stub = resolveAccountStub(parsed.userId);
    const meta = extractSessionRequestMeta(request);
    const verified = await stub.verifyDeviceToken(parsed.fullToken, meta);
    if (!verified || isSessionScoped(verified)) return null;
    assertSubdomainMatchesUser(url.hostname, verified.userId, publicDomain);
    return {
      userId: verified.userId,
      authMode: "web-cookie",
      deviceId: verified.deviceId,
      stub,
    };
  }
  return tryAuthenticateAccessContext(
    request,
    authEnv,
    url,
    resolveAccountStub,
    publicDomain,
    options,
  );
}

export type ResolvedWebSession =
  | { readonly authenticated: false }
  | {
      readonly authenticated: true;
      readonly authMode: "web-cookie" | "cloudflare-access";
      readonly username: string;
      readonly deviceId?: string;
      readonly email?: string;
      readonly handoffRedirectUrl: string | null;
      readonly renewedSessionToken?: string;
    };

export async function resolveWebSessionForPage(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  nextPath: string,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
  authEnv?: ControlPlaneAuthEnv,
  options?: WorkerRuntimeOptions,
): Promise<ResolvedWebSession> {
  const cookieToken = readCookieValue(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (cookieToken && isDeviceTokenFormat(cookieToken)) {
    const parsed = parseDeviceToken(cookieToken);
    if (!parsed) return { authenticated: false };
    const tenant = extractTenantSubdomain(url.hostname, publicDomain);
    if (tenant !== null && tenant !== parsed.userId) {
      return { authenticated: false };
    }
    const stub = resolveAccountStub(parsed.userId);
    const meta = extractSessionRequestMeta(request);
    const verified = await stub.verifyDeviceToken(parsed.fullToken, meta);
    if (!verified || isSessionScoped(verified)) {
      return { authenticated: false };
    }
    assertSubdomainMatchesUser(url.hostname, verified.userId, publicDomain);
    let handoffRedirectUrl: string | null = null;
    if (tenant === null && isPublicDomainHost(url.hostname, publicDomain)) {
      const handoff = unwrapDoResult(
        await stub.webHandoff(verified.userId, {
          mode: "create",
          selfOrigin: url.origin,
          hostname: url.hostname,
        }),
      );
      if ("webLoginUrl" in handoff) {
        const target = new URL(handoff.webLoginUrl);
        if (nextPath !== DEFAULT_APP_PATH) {
          target.searchParams.set("next", nextPath);
        }
        handoffRedirectUrl = target.toString();
      }
    }
    return {
      authenticated: true,
      authMode: "web-cookie",
      username: verified.userId,
      deviceId: verified.deviceId,
      handoffRedirectUrl,
      ...(verified.renewedExpiresAtMs !== undefined ? { renewedSessionToken: parsed.fullToken } : {}),
    };
  }

  try {
    const accessAuth = await tryAuthenticateAccessContext(
      request,
      authEnv,
      url,
      resolveAccountStub,
      publicDomain,
      options,
    );
    if (!accessAuth) {
      return { authenticated: false };
    }
    return {
      authenticated: true,
      authMode: "cloudflare-access",
      username: accessAuth.userId,
      ...(accessAuth.email ? { email: accessAuth.email } : {}),
      handoffRedirectUrl: null,
    };
  } catch {
    return { authenticated: false };
  }
}

export function buildLoginRedirectUrl(nextPath: string): string {
  const safeNext = normalizeAppReturnTo(nextPath) ?? DEFAULT_APP_PATH;
  return `/auth/login?next=${encodeURIComponent(safeNext)}`;
}

export function normalizeAppReturnTo(raw: unknown): string | null {
  const safe = sanitizeWebReturnTo(raw);
  if (!safe) return null;
  if (safe === "/apps") return DEFAULT_APP_PATH;
  if (safe.startsWith("/apps?")) {
    const qs = new URLSearchParams(safe.slice("/apps?".length));
    const tab = qs.get("tab");
    if (tab === "devices" || tab === "access") return "/access";
    if (tab === "activity") return "/activity";
    qs.delete("tab");
    const rest = qs.toString();
    return rest ? `${DEFAULT_APP_PATH}?${rest}` : DEFAULT_APP_PATH;
  }
  return safe;
}

export function requireDirectoryStub(options?: WorkerRuntimeOptions): DirectoryStub {
  if (!options?.resolveDirectoryStub) {
    throw new HttpError(503, "Directory service is not configured");
  }
  return options.resolveDirectoryStub();
}

export function unwrapDoResult<T>(res: DoResult<T>): T {
  if (res.ok) return res.value;
  if (res.code !== undefined) {
    throw new McpRpcError(res.code, res.error);
  }
  throw new HttpError(res.status, res.error, res.details, res.errorCode, res.extra);
}

export function decodePathParam(raw: string, label: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, `Malformed percent-encoding in ${label}`);
  }
}

export function parseServerPathParam(rawName: string | undefined): string {
  if (!rawName) throw new HttpError(400, "Missing server name");
  return parseValidName(decodePathParam(rawName, "server name"), "server name");
}

export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
}

export async function readOptionalJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
}

export function renderOAuthPage(
  status: number,
  html: string,
  extraHeaders?: Record<string, string>,
  request?: Request,
): Response {
  const themedHtml = request
    ? applyThemeCookieToHtml(html, readCookieValue(request.headers.get("Cookie"), THEME_COOKIE_NAME))
    : html;
  return new Response(themedHtml, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
      ...(extraHeaders ?? {}),
    },
  });
}
