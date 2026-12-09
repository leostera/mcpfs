import { AccountDO, type DoResult } from "./account-do";
import {
  authenticateControlPlane,
  extractBearerToken,
  isFixtureEnabled,
  isLoopbackHost,
  type ControlPlaneAuthEnv,
} from "./auth";
import { DirectoryDO } from "./directory-do";
import {
  buildMagicLinkUrl,
  buildSignInEmail,
  DEFAULT_EMAIL_FROM,
  parseAuthCode,
  parseAuthCompleteInput,
  parseAuthStartInput,
  parseAuthState,
  parseLoopbackCallbackUrl,
  renderAuthClickHtml,
  type AuthEmailMessage,
  type EmailSender,
} from "./email-auth";
import { handleFixtureMcp } from "./fixture-mcp";
import { McpRpcError } from "./mcp-client";
import { isDeviceTokenFormat, parseDeviceToken } from "./secrets";
import {
  HttpError,
  isRecord,
  parseLoginInput,
  parseRpcCallInput,
  parseServerUpsertInput,
  parseValidName,
  parseWorkspaceName,
} from "./types";

export { AccountDO, DirectoryDO };

export type AccountStub = Pick<
  AccountDO,
  | "login"
  | "verifyDeviceToken"
  | "revokeSession"
  | "revokeAllSessions"
  | "bootstrap"
  | "listServers"
  | "upsertServer"
  | "deleteServer"
  | "syncNow"
  | "enqueueSync"
  | "getSyncOperation"
  | "listWorkspaces"
  | "ensureWorkspace"
  | "deleteWorkspace"
  | "invokeTool"
>;

export type DirectoryStub = Pick<
  DirectoryDO,
  "createChallenge" | "verifyChallenge" | "claimUsername"
>;

export type AccountStubResolver = (userId: string) => AccountStub;
export type DirectoryStubResolver = () => DirectoryStub;

export interface WorkerRuntimeOptions {
  readonly resolveDirectoryStub?: DirectoryStubResolver;
  readonly emailSender?: EmailSender;
}

export interface AuthenticatedContext {
  readonly userId: string;
  readonly authMode: "device-token" | "cloudflare-access" | "bearer" | "local-dev";
  readonly deviceId?: string;
  readonly stub: AccountStub;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleWorkerRequest(
      request,
      extractAuthEnv(env),
      (userId) => ctx.exports.AccountDO.getByName(userId),
      {
        resolveDirectoryStub: () => ctx.exports.DirectoryDO.getByName("global"),
        emailSender: extractEmailSender(env),
      },
    );
  },
} satisfies ExportedHandler<Env>;

export async function handleWorkerRequest(
  request: Request,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
  options?: WorkerRuntimeOptions,
): Promise<Response> {
  try {
    const url = new URL(request.url);

    if (url.pathname === "/_fixture/mcp") {
      if (!isFixtureEnabled(url, authEnv)) {
        throw new HttpError(404, "Not Found");
      }
      return handleFixtureMcp(request);
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true, service: "mcpfs" });
    }

    // Email magic-link + loopback auth endpoints (global, non-tenant)
    if (url.pathname === "/api/auth/start" && request.method === "POST") {
      return await handleAuthStart(request, url, authEnv, options);
    }

    if (url.pathname === "/auth/click" && request.method === "GET") {
      return handleAuthClick(url);
    }

    if (url.pathname === "/api/auth/complete" && request.method === "POST") {
      return await handleAuthComplete(request, url, resolveAccountStub, options);
    }

    // Legacy control-plane login (global, non-tenant)
    if (url.pathname === "/api/login" && request.method === "POST") {
      const identity = await authenticateControlPlane(request, authEnv, url);
      const body = await readOptionalJsonBody(request);
      const loginInput = parseLoginInput(body);
      const stub = resolveAccountStub(identity.user);
      const session = unwrapDoResult(
        await stub.login(identity.user, loginInput.deviceName, loginInput.ttlSeconds),
      );
      return Response.json({
        userId: session.userId,
        deviceId: session.deviceId,
        deviceName: session.deviceName,
        token: session.token,
        expiresAt: session.expiresAt,
        apiUrl: url.origin,
      });
    }

    // Resolve either legacy `/api/*` or tenant-scoped `/u/:username/api/*`
    const { apiPath, tenantUsername } = resolveApiRoute(url.pathname);

    // 2. GET (/u/:username)?/api/whoami
    if (apiPath === "/api/whoami" && request.method === "GET") {
      const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
        tenantUsername,
        allowControlPlane: true,
      });
      return Response.json({
        ok: true,
        userId: auth.userId,
        authMode: auth.authMode,
        ...(auth.deviceId ? { deviceId: auth.deviceId } : {}),
      });
    }

    // 3. GET (/u/:username)?/api/bootstrap (device token only)
    if (apiPath === "/api/bootstrap" && request.method === "GET") {
      const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
        tenantUsername,
        allowControlPlane: false,
      });
      const payload = unwrapDoResult(await auth.stub.bootstrap(auth.userId));
      return Response.json(payload);
    }

    // 4. GET (/u/:username)?/api/servers
    if (apiPath === "/api/servers" && request.method === "GET") {
      const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
        tenantUsername,
        allowControlPlane: true,
      });
      const result = await auth.stub.listServers();
      return Response.json(result);
    }

    // 5 & 6. POST / DELETE (/u/:username)?/api/servers/:name
    const serverMatch = /^\/api\/servers\/([^/]+)$/.exec(apiPath);
    if (serverMatch) {
      const rawName = serverMatch[1];
      if (!rawName) throw new HttpError(400, "Missing server name");
      const serverName = parseValidName(decodePathParam(rawName, "server name"), "server name");

      if (request.method === "POST") {
        const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
          tenantUsername,
          allowControlPlane: true,
        });
        const body = await readJsonBody(request);
        const input = parseServerUpsertInput(serverName, body);
        const res = unwrapDoResult(await auth.stub.upsertServer(auth.userId, input, url.origin));
        return Response.json(res);
      }

      if (request.method === "DELETE") {
        const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
          tenantUsername,
          allowControlPlane: true,
        });
        const res = unwrapDoResult(
          await auth.stub.deleteServer(auth.userId, serverName, url.origin),
        );
        return Response.json(res);
      }

      throw new HttpError(405, `Unsupported method ${request.method} on ${url.pathname}`);
    }

    // 7. POST (/u/:username)?/api/sync (?async=1 optional)
    if (apiPath === "/api/sync" && request.method === "POST") {
      const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
        tenantUsername,
        allowControlPlane: true,
      });
      if (url.searchParams.get("async") === "1") {
        const idempotencyKey = request.headers.get("Idempotency-Key") ?? undefined;
        const enqueued = unwrapDoResult(
          await auth.stub.enqueueSync(auth.userId, url.origin, idempotencyKey),
        );
        return Response.json(enqueued, { status: 202 });
      }
      const record = unwrapDoResult(await auth.stub.syncNow(auth.userId, url.origin));
      return Response.json(record);
    }

    // 8. GET (/u/:username)?/api/sync/:opId
    const syncOpMatch = /^\/api\/sync\/([^/]+)$/.exec(apiPath);
    if (syncOpMatch && request.method === "GET") {
      const rawOpId = syncOpMatch[1];
      if (!rawOpId) throw new HttpError(400, "Missing operation id");
      const opId = decodePathParam(rawOpId, "operation id");
      const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
        tenantUsername,
        allowControlPlane: true,
      });
      const result = await auth.stub.getSyncOperation(opId);
      return Response.json(result);
    }

    // 9. GET (/u/:username)?/api/workspaces (device token only)
    if (apiPath === "/api/workspaces" && request.method === "GET") {
      const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
        tenantUsername,
        allowControlPlane: false,
      });
      const workspaces = unwrapDoResult(await auth.stub.listWorkspaces(auth.userId));
      return Response.json({ workspaces });
    }

    // 10 & 11. POST / DELETE (/u/:username)?/api/workspaces/:name (device token only)
    const wsMatch = /^\/api\/workspaces\/([^/]+)$/.exec(apiPath);
    if (wsMatch) {
      const rawName = wsMatch[1];
      if (!rawName) throw new HttpError(400, "Missing workspace name");
      const wsName = parseWorkspaceName(decodePathParam(rawName, "workspace name"));

      if (request.method === "POST") {
        const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
          tenantUsername,
          allowControlPlane: false,
        });
        const ws = unwrapDoResult(await auth.stub.ensureWorkspace(auth.userId, wsName));
        return Response.json(ws);
      }

      if (request.method === "DELETE") {
        const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
          tenantUsername,
          allowControlPlane: false,
        });
        const res = unwrapDoResult(await auth.stub.deleteWorkspace(wsName));
        return Response.json(res);
      }

      throw new HttpError(405, `Unsupported method ${request.method} on ${url.pathname}`);
    }

    // 12. POST (/u/:username)?/api/rpc (device token only)
    if (apiPath === "/api/rpc" && request.method === "POST") {
      const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
        tenantUsername,
        allowControlPlane: false,
      });
      const body = await readJsonBody(request);
      const rpcInput = parseRpcCallInput(body);
      const result = unwrapDoResult(await auth.stub.invokeTool(auth.userId, rpcInput, url.origin));
      return Response.json(result);
    }

    // 13a. DELETE (/u/:username)?/api/sessions (revoke all device tokens)
    if (apiPath === "/api/sessions" && request.method === "DELETE") {
      const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
        tenantUsername,
        allowControlPlane: true,
      });
      const res = await auth.stub.revokeAllSessions();
      return Response.json(res);
    }

    // 13b. DELETE (/u/:username)?/api/sessions/:deviceId (revoke one device token)
    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(apiPath);
    if (sessionMatch && request.method === "DELETE") {
      const rawDeviceId = sessionMatch[1];
      if (!rawDeviceId) throw new HttpError(400, "Missing device id");
      const deviceId = decodePathParam(rawDeviceId, "device id");
      const auth = await authenticateRoute(request, authEnv, url, resolveAccountStub, {
        tenantUsername,
        allowControlPlane: true,
      });
      const res = unwrapDoResult(await auth.stub.revokeSession(deviceId));
      return Response.json(res);
    }

    return Response.json(
      {
        service: "mcpfs",
        version: "v2",
        routes: {
          health: "GET /health",
          authStart: "POST /api/auth/start",
          authClick: "GET /auth/click",
          authComplete: "POST /api/auth/complete",
          login: "POST /api/login",
          whoami: "GET /api/whoami | GET /u/:username/api/whoami",
          bootstrap: "GET /api/bootstrap | GET /u/:username/api/bootstrap",
          listServers: "GET /api/servers | GET /u/:username/api/servers",
          upsertServer: "POST /api/servers/:name | POST /u/:username/api/servers/:name",
          deleteServer: "DELETE /api/servers/:name | DELETE /u/:username/api/servers/:name",
          sync: "POST /api/sync[?async=1] | POST /u/:username/api/sync[?async=1]",
          syncStatus: "GET /api/sync/:opId | GET /u/:username/api/sync/:opId",
          listWorkspaces: "GET /api/workspaces | GET /u/:username/api/workspaces",
          createWorkspace: "POST /api/workspaces/:name | POST /u/:username/api/workspaces/:name",
          deleteWorkspace: "DELETE /api/workspaces/:name | DELETE /u/:username/api/workspaces/:name",
          rpc: "POST /api/rpc | POST /u/:username/api/rpc",
          revokeSession: "DELETE /api/sessions/:deviceId | DELETE /u/:username/api/sessions/:deviceId",
          revokeAllSessions: "DELETE /api/sessions | DELETE /u/:username/api/sessions",
          ...(isFixtureEnabled(url, authEnv) ? { fixtureMcp: "POST /_fixture/mcp" } : {}),
        },
      },
      { status: 404 },
    );
  } catch (err) {
    if (err instanceof HttpError) {
      return Response.json(
        { error: err.message, ...(err.details !== undefined ? { details: err.details } : {}) },
        { status: err.status },
      );
    }
    if (err instanceof McpRpcError) {
      return Response.json({ error: err.message, code: err.code }, { status: 502 });
    }
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ error: message }, { status: 500 });
  }
}

async function handleAuthStart(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
  options?: WorkerRuntimeOptions,
): Promise<Response> {
  const body = await readJsonBody(request);
  const input = parseAuthStartInput(body);
  const directory = requireDirectoryStub(options);
  const challenge = unwrapDoResult(await directory.createChallenge(input.email));

  const magicLink = input.callbackUrl
    ? buildMagicLinkUrl(url.origin, challenge.code, input.callbackUrl, input.state)
    : undefined;
  const fromAddr = authEnv.MCPFS_EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM;
  const message = buildSignInEmail({
    to: challenge.email,
    from: fromAddr,
    code: challenge.code,
    ...(magicLink ? { magicLink } : {}),
  });

  const isLoopback = isLoopbackHost(url.hostname);
  await deliverAuthEmail(message, options?.emailSender, isLoopback);

  if (isLoopback) {
    console.warn(
      `[mcpfs auth] sign-in code for ${challenge.email}: ${challenge.code}${
        magicLink ? ` | link: ${magicLink}` : ""
      }`,
    );
  }

  return Response.json({
    ok: true,
    expiresInSeconds: challenge.expiresInSeconds,
    ...(isLoopback ? { devCode: challenge.code } : {}),
  });
}

function handleAuthClick(url: URL): Response {
  const code = parseAuthCode(url.searchParams.get("code"));
  const rawCallback = url.searchParams.get("callback");
  const state = parseAuthState(url.searchParams.get("state"));

  if (rawCallback !== null && rawCallback !== "") {
    const validatedCallback = parseLoopbackCallbackUrl(rawCallback, {
      requireCallbackPath: false,
    });
    const target = new URL(validatedCallback);
    target.searchParams.set("code", code);
    if (state !== undefined) {
      target.searchParams.set("state", state);
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: target.toString(),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  }

  return new Response(renderAuthClickHtml(code), {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}

async function handleAuthComplete(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  options?: WorkerRuntimeOptions,
): Promise<Response> {
  const body = await readJsonBody(request);
  const input = parseAuthCompleteInput(body);
  const directory = requireDirectoryStub(options);

  if (input.step === "verify_code") {
    const verified = unwrapDoResult(await directory.verifyChallenge(input.email, input.code));
    if (verified.status === "needs_username") {
      return Response.json({
        status: "needs_username",
        email: verified.email,
        claimToken: verified.claimToken,
        suggestedUsername: verified.suggestedUsername,
      });
    }

    const stub = resolveAccountStub(verified.username);
    const session = unwrapDoResult(await stub.login(verified.username, input.deviceName));
    const { servers } = await stub.listServers();
    return Response.json({
      status: "authenticated",
      username: verified.username,
      accountUrl: `${url.origin}/u/${verified.username}`,
      apiBase: `${url.origin}/u/${verified.username}/api`,
      token: session.token,
      expiresAt: session.expiresAt,
      servers,
    });
  }

  const claimed = unwrapDoResult(await directory.claimUsername(input.claimToken, input.username));
  const stub = resolveAccountStub(claimed.username);
  const session = unwrapDoResult(await stub.login(claimed.username, input.deviceName));
  return Response.json({
    status: "authenticated",
    username: claimed.username,
    accountUrl: `${url.origin}/u/${claimed.username}`,
    apiBase: `${url.origin}/u/${claimed.username}/api`,
    token: session.token,
    expiresAt: session.expiresAt,
    servers: [],
  });
}

async function deliverAuthEmail(
  message: AuthEmailMessage,
  emailSender: EmailSender | undefined,
  isLoopback: boolean,
): Promise<void> {
  if (!emailSender) {
    if (!isLoopback) {
      throw new HttpError(503, "Email delivery is not configured");
    }
    return;
  }

  try {
    await emailSender.send(message);
  } catch (err) {
    if (!isLoopback) {
      throw new HttpError(502, "Failed to deliver sign-in email");
    }
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`[mcpfs auth] local email send failed; using loopback devCode (${detail})`);
  }
}

function resolveApiRoute(pathname: string): {
  readonly apiPath: string;
  readonly tenantUsername?: string;
} {
  const tenantMatch = /^\/u\/([^/]+)(\/api(?:\/.*)?)$/.exec(pathname);
  if (!tenantMatch) {
    return { apiPath: pathname };
  }
  const rawUsername = tenantMatch[1];
  const restPath = tenantMatch[2];
  if (!rawUsername || !restPath) {
    throw new HttpError(400, "Invalid account path");
  }
  return {
    tenantUsername: decodePathParam(rawUsername, "username"),
    apiPath: restPath,
  };
}

async function authenticateRoute(
  request: Request,
  authEnv: ControlPlaneAuthEnv,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  opts: { readonly tenantUsername?: string; readonly allowControlPlane: boolean },
): Promise<AuthenticatedContext> {
  if (opts.tenantUsername !== undefined) {
    const auth = await authenticateDeviceToken(request, resolveAccountStub);
    if (auth.userId !== opts.tenantUsername) {
      throw new HttpError(403, "Forbidden: authenticated user does not match requested account");
    }
    return auth;
  }

  if (opts.allowControlPlane) {
    return authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
  }
  return authenticateDeviceToken(request, resolveAccountStub);
}

async function authenticateDeviceToken(
  request: Request,
  resolveAccountStub: AccountStubResolver,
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
  const verified = await stub.verifyDeviceToken(parsed.fullToken);
  if (!verified) {
    throw new HttpError(401, "Invalid, expired, or revoked mcpfs device token");
  }
  return {
    userId: verified.userId,
    authMode: "device-token",
    deviceId: verified.deviceId,
    stub,
  };
}

async function authenticateDeviceOrControlPlane(
  request: Request,
  authEnv: ControlPlaneAuthEnv,
  url: URL,
  resolveAccountStub: AccountStubResolver,
): Promise<AuthenticatedContext> {
  const bearer = extractBearerToken(request);
  if (bearer && isDeviceTokenFormat(bearer)) {
    return authenticateDeviceToken(request, resolveAccountStub);
  }
  const identity = await authenticateControlPlane(request, authEnv, url);
  return {
    userId: identity.user,
    authMode: identity.authMode,
    stub: resolveAccountStub(identity.user),
  };
}

function requireDirectoryStub(options?: WorkerRuntimeOptions): DirectoryStub {
  if (!options?.resolveDirectoryStub) {
    throw new HttpError(503, "Directory service is not configured");
  }
  return options.resolveDirectoryStub();
}

function unwrapDoResult<T>(res: DoResult<T>): T {
  if (res.ok) return res.value;
  if (res.code !== undefined) {
    throw new McpRpcError(res.code, res.error);
  }
  throw new HttpError(res.status, res.error, res.details);
}

function extractEmailSender(env: Env): EmailSender | undefined {
  const emailBinding: SendEmail | undefined = env.EMAIL;
  if (!emailBinding || typeof emailBinding.send !== "function") {
    return undefined;
  }
  return {
    send: (msg: AuthEmailMessage) => emailBinding.send(msg),
  };
}

function extractAuthEnv(env: Env): ControlPlaneAuthEnv {
  const raw: unknown = env;
  if (!isRecord(raw)) return {};
  return {
    CF_ACCESS_TEAM_DOMAIN:
      typeof raw.CF_ACCESS_TEAM_DOMAIN === "string" ? raw.CF_ACCESS_TEAM_DOMAIN : undefined,
    CF_ACCESS_AUD: typeof raw.CF_ACCESS_AUD === "string" ? raw.CF_ACCESS_AUD : undefined,
    MCPFS_ADMIN_TOKEN:
      typeof raw.MCPFS_ADMIN_TOKEN === "string" ? raw.MCPFS_ADMIN_TOKEN : undefined,
    MCPFS_ENABLE_FIXTURE:
      typeof raw.MCPFS_ENABLE_FIXTURE === "string" ? raw.MCPFS_ENABLE_FIXTURE : undefined,
    MCPFS_MASTER_KEY:
      typeof raw.MCPFS_MASTER_KEY === "string" ? raw.MCPFS_MASTER_KEY : undefined,
    MCPFS_EMAIL_FROM:
      typeof raw.MCPFS_EMAIL_FROM === "string" ? raw.MCPFS_EMAIL_FROM : undefined,
  };
}

function decodePathParam(raw: string, label: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, `Malformed percent-encoding in ${label}`);
  }
}

async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
}

async function readOptionalJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
}
