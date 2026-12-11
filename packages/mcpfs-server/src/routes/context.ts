import type { Context } from "hono";
import type { Account, DoResult } from "../account-do.js";
import type {
  ClaimUsernameResult,
  StartChallengeResult,
  VerifyChallengeResult,
} from "../account/identity/identity-do.js";
import type { AccountOwnerProfile } from "../account/identity/ownership.js";
import type { IdentityStub } from "../account/identity/sharded-auth.js";
import type { FlagshipEvaluator, SignupGateStub } from "../account/identity/signup-gate.js";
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
  type ControlPlaneAuthEnv,
} from "../auth.js";
import {
  DEFAULT_PUBLIC_DOMAIN,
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
export type SignupGateStubResolver = () => SignupGateStub;

export interface AssetsFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface WorkerRuntimeOptions {
  readonly resolveIdentityStub?: IdentityStubResolver;
  readonly resolveDirectoryStub?: DirectoryStubResolver;
  readonly resolveSignupGateStub?: SignupGateStubResolver;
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

export async function authenticateDeviceOrWebCookie(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): Promise<AuthenticatedContext> {
  const bearer = extractBearerToken(request);
  if (bearer && isDeviceTokenFormat(bearer)) {
    return authenticateDeviceToken(request, url, resolveAccountStub, publicDomain);
  }
  const cookieToken = readCookieValue(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (cookieToken && isDeviceTokenFormat(cookieToken)) {
    return authenticateWebCookie(request, cookieToken, url, resolveAccountStub, publicDomain);
  }
  throw new HttpError(401, "Missing mcpfs device token or web session");
}

export async function authenticateDeviceOrControlPlane(
  request: Request,
  authEnv: ControlPlaneAuthEnv,
  url: URL,
  resolveAccountStub: AccountStubResolver,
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
  assertSubdomainMatchesUser(url.hostname, identity.user, publicDomain);
  return {
    userId: identity.user,
    authMode: identity.authMode,
    stub: resolveAccountStub(identity.user),
  };
}

export async function readAuthenticatedWebCookie(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): Promise<AuthenticatedContext | null> {
  const cookieToken = readCookieValue(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (!cookieToken || !isDeviceTokenFormat(cookieToken)) return null;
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

export type ResolvedWebSession =
  | { readonly authenticated: false }
  | {
      readonly authenticated: true;
      readonly username: string;
      readonly deviceId: string;
      readonly handoffRedirectUrl: string | null;
      readonly renewedSessionToken?: string;
    };

export async function resolveWebSessionForPage(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  nextPath: string,
  publicDomain = DEFAULT_PUBLIC_DOMAIN,
): Promise<ResolvedWebSession> {
  const cookieToken = readCookieValue(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (!cookieToken || !isDeviceTokenFormat(cookieToken)) {
    return { authenticated: false };
  }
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
    username: verified.userId,
    deviceId: verified.deviceId,
    handoffRedirectUrl,
    ...(verified.renewedExpiresAtMs !== undefined ? { renewedSessionToken: parsed.fullToken } : {}),
  };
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
