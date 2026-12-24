import { parseServerKind } from "../connectors/types.js";
import { McpAuthRequiredError, McpCloudflareAccessError, isCloudflareAccessRedirectUrl } from "../mcp-client.js";
import { OAuthError, type OAuthGrant } from "../mcp-oauth.js";
import { collectRedactionPatterns, redactError, redactString } from "../secrets.js";
import {
  HttpError,
  MAX_UPSTREAM_UPLOAD_BYTES,
  type ServerConnectionStatus,
  type UpstreamUploadRequest,
  type UpstreamUploadResult,
} from "../types.js";
import {
  createOAuthFlowLinkRow,
  decryptServerRowsWithOAuth,
  prepareOAuthForServerRow,
} from "./oauth-flow.js";
import {
  markServerNeedsSignInRow,
  readServerRow,
  readServerRows,
  resolveEffectiveServerStatus,
  type ServerRow,
} from "./store.js";

const UPLOAD_TIMEOUT_MS = 180_000;
const FORBIDDEN_CALLER_HEADERS = new Set([
  "authorization",
  "cookie",
  "host",
  "proxy-authorization",
  "x-forwarded-for",
  "x-forwarded-host",
  "cf-access-client-id",
  "cf-access-client-secret",
  "cf-access-jwt-assertion",
]);

export interface ExecuteUpstreamUploadParams {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPrunePendingOAuth: (atMs: number) => Promise<unknown>;
  readonly userId: string;
  readonly input: UpstreamUploadRequest;
  readonly selfOrigin: string;
  readonly allowedServers?: readonly string[];
  readonly renewGrant: (row: ServerRow, force: boolean) => Promise<OAuthGrant | null>;
  readonly fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

export function validateSameOriginUploadUrl(uploadUrl: string, serverUrl: string): URL {
  let target: URL;
  let server: URL;
  try {
    target = new URL(uploadUrl);
    server = new URL(serverUrl);
  } catch {
    throw new HttpError(400, "Invalid upload URL");
  }
  if (target.protocol !== "https:" && !(target.protocol === "http:" && isLoopbackHost(target.hostname))) {
    throw new HttpError(400, "Upload URL must use HTTPS");
  }
  if (target.username || target.password) {
    throw new HttpError(400, "Upload URL must not contain embedded credentials");
  }
  if (target.origin !== server.origin) {
    throw new HttpError(400, "Upload URL origin must match the MCP server origin");
  }
  return target;
}

export function sanitizeUploadHeaders(
  callerHeaders: Readonly<Record<string, string>>,
  serverHeaders: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(callerHeaders)) {
    const lower = k.toLowerCase();
    if (FORBIDDEN_CALLER_HEADERS.has(lower) || lower.startsWith("cf-access-")) {
      throw new HttpError(400, `Header "${k}" is not allowed on upload requests`);
    }
    merged[k] = v;
  }
  // Sealed server headers (e.g. Authorization, CF-Access) always override caller headers.
  for (const [k, v] of Object.entries(serverHeaders)) {
    merged[k] = v;
  }
  return merged;
}

async function sendUploadAttempt(params: {
  readonly uploadUrl: URL;
  readonly method: "PUT" | "POST";
  readonly headers: Record<string, string>;
  readonly body: ArrayBuffer;
  readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}): Promise<UpstreamUploadResult> {
  const res = await params.fetchImpl(params.uploadUrl.toString(), {
    method: params.method,
    headers: params.headers,
    body: params.body,
    redirect: "manual",
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location");
    if (isCloudflareAccessRedirectUrl(location, params.uploadUrl.toString())) {
      throw new McpCloudflareAccessError(params.uploadUrl.toString());
    }
    throw new HttpError(502, `Upstream upload endpoint redirected (HTTP ${res.status}); redirects are not allowed`);
  }
  if (res.status === 401) {
    throw new McpAuthRequiredError(res.headers.get("www-authenticate"));
  }
  const body = await res.text();
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    body,
  };
}

async function handleUploadAuthRequired(params: {
  readonly storage: DurableObjectStorage;
  readonly env: unknown;
  readonly armPrunePendingOAuth: (atMs: number) => Promise<unknown>;
  readonly renewGrant: (row: ServerRow, force: boolean) => Promise<OAuthGrant | null>;
  readonly userId: string;
  readonly targetRow: ServerRow;
  readonly uploadUrl: URL;
  readonly input: UpstreamUploadRequest;
  readonly selfOrigin: string;
  readonly authErr: McpAuthRequiredError;
  readonly redactionPatterns: readonly string[];
  readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}): Promise<UpstreamUploadResult> {
  const {
    storage,
    env,
    armPrunePendingOAuth,
    renewGrant,
    userId,
    targetRow,
    uploadUrl,
    input,
    selfOrigin,
    authErr,
    redactionPatterns,
    fetchImpl,
  } = params;
  const latestRow = readServerRow(storage.sql, targetRow.name);
  if (!latestRow) {
    throw new HttpError(404, `Unknown MCP server "${targetRow.name}"`);
  }
  if (latestRow.oauth_generation > targetRow.oauth_generation) {
    throw new HttpError(
      401,
      `MCP server "${targetRow.name}" credentials rotated during request; retry`,
      undefined,
      "credentials_rotated",
      { server: targetRow.name },
    );
  }
  if (latestRow.oauth_grant_enc) {
    const renewed = await renewGrant(latestRow, true);
    if (renewed) {
      const retryServerHeaders = { Authorization: `Bearer ${renewed.accessToken}` };
      const retryPatterns = collectRedactionPatterns(
        [retryServerHeaders],
        [...redactionPatterns, renewed.accessToken, renewed.refreshToken],
      );
      try {
        const res = await sendUploadAttempt({
          uploadUrl,
          method: input.method,
          headers: sanitizeUploadHeaders(input.headers, retryServerHeaders),
          body: input.body,
          fetchImpl,
        });
        return {
          status: res.status,
          contentType: res.contentType,
          body: redactString(res.body, retryPatterns),
        };
      } catch (retryErr) {
        if (!(retryErr instanceof McpAuthRequiredError)) {
          throw redactError(retryErr, retryPatterns);
        }
      }
    }
  }
  markServerNeedsSignInRow(
    storage.sql,
    latestRow.name,
    latestRow.oauth_generation,
    "Upstream MCP server returned HTTP 401 Unauthorized on upload",
  );
  let prep: { status: ServerConnectionStatus; signInUrl: string | null } = {
    status: "needs_sign_in",
    signInUrl: null,
  };
  try {
    prep = await prepareOAuthForServerRow(
      storage,
      env,
      armPrunePendingOAuth,
      userId,
      latestRow.name,
      selfOrigin,
      authErr.wwwAuthenticate,
      latestRow.oauth_generation,
    );
  } catch (err) {
    if (!(err instanceof OAuthError)) prep = { status: "needs_sign_in", signInUrl: null };
  }
  const errorCode: ServerConnectionStatus =
    prep.status === "needs_client" ? "needs_client" : "needs_sign_in";
  throw new HttpError(
    401,
    prep.signInUrl
      ? `Server "${latestRow.name}" requires sign-in`
      : `Server "${latestRow.name}" requires an OAuth client ID before signing in`,
    undefined,
    errorCode,
    { server: latestRow.name, ...(prep.signInUrl ? { signInUrl: prep.signInUrl } : {}) },
  );
}

export async function executeUpstreamUploadRequest(
  params: ExecuteUpstreamUploadParams,
): Promise<UpstreamUploadResult> {
  const { storage, env, armPrunePendingOAuth, userId, input, selfOrigin, allowedServers, renewGrant } =
    params;
  const fetchImpl = params.fetchImpl ?? ((u, init) => fetch(u, init));

  if (input.body.byteLength > MAX_UPSTREAM_UPLOAD_BYTES) {
    throw new HttpError(413, `Upload payload exceeds maximum size of ${MAX_UPSTREAM_UPLOAD_BYTES} bytes`);
  }
  if (allowedServers !== undefined && !allowedServers.includes(input.server)) {
    throw new HttpError(403, `This device is not authorized to access server "${input.server}"`);
  }

  const rows = readServerRows(storage.sql);
  const targetRow = rows.find((r) => r.name === input.server);
  if (!targetRow) {
    throw new HttpError(404, `Unknown MCP server "${input.server}"`);
  }

  const serverKind = parseServerKind(targetRow.kind);
  if (serverKind !== "mcp") {
    throw new HttpError(400, `Server "${targetRow.name}" does not support upstream MCP uploads`);
  }

  const uploadUrl = validateSameOriginUploadUrl(input.uploadUrl, targetRow.url);

  const status = resolveEffectiveServerStatus(targetRow);
  if (status === "needs_sign_in" || status === "needs_client") {
    const canBuildLink =
      status === "needs_sign_in" && targetRow.oauth_client_enc && targetRow.oauth_discovery_json;
    const signInUrl = canBuildLink
      ? await createOAuthFlowLinkRow(
          storage.sql,
          armPrunePendingOAuth,
          userId,
          targetRow.name,
          selfOrigin,
          serverKind,
        )
      : null;
    throw new HttpError(
      401,
      status === "needs_client"
        ? `Server "${targetRow.name}" requires an OAuth client ID before signing in`
        : `Server "${targetRow.name}" requires sign-in`,
      undefined,
      status,
      { server: targetRow.name, ...(signInUrl ? { signInUrl } : {}) },
    );
  }

  const { servers: decryptedServers, extraSecrets } = await decryptServerRowsWithOAuth({
    sql: storage.sql,
    env,
    userId,
    rows,
    selfOrigin,
    targetServerName: targetRow.name,
    renewGrant,
  });
  const targetServer = decryptedServers.find((s) => s.name === input.server);
  if (!targetServer) {
    throw new HttpError(404, `Unknown MCP server "${input.server}"`);
  }

  const redactionPatterns = collectRedactionPatterns(
    decryptedServers.map((s) => s.headers),
    extraSecrets,
  );
  const headers = sanitizeUploadHeaders(input.headers, targetServer.headers ?? {});

  try {
    const res = await sendUploadAttempt({
      uploadUrl,
      method: input.method,
      headers,
      body: input.body,
      fetchImpl,
    });
    return {
      status: res.status,
      contentType: res.contentType,
      body: redactString(res.body, redactionPatterns),
    };
  } catch (err) {
    if (err instanceof McpCloudflareAccessError) {
      throw err;
    }
    if (err instanceof McpAuthRequiredError) {
      return handleUploadAuthRequired({
        storage,
        env,
        armPrunePendingOAuth,
        renewGrant,
        userId,
        targetRow,
        uploadUrl,
        input,
        selfOrigin,
        authErr: err,
        redactionPatterns,
        fetchImpl,
      });
    }
    throw redactError(err, redactionPatterns);
  }
}
