import { renderAppsHtml } from "./account/apps-ui";
import { handleSelfMcpRequest } from "./account/mcp-self";
import {
  assertCookieCsrf,
  buildSessionCookie,
  clearSessionCookie,
  parseWebHandoffToken,
  resolveAccountWebOrigin,
  sanitizeWebReturnTo,
  SESSION_COOKIE_NAME,
  WEB_SESSION_TTL_SECONDS,
} from "./account/web-auth";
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
  buildWebMagicLinkUrl,
  DEFAULT_EMAIL_FROM,
  extractTenantSubdomain,
  isPublicDomainHost,
  parseAuthCode,
  parseAuthCompleteInput,
  parseAuthStartInput,
  parseAuthState,
  parseLoopbackCallbackUrl,
  parseNormalizedEmail,
  renderAuthClickHtml,
  resolveAccountUrl,
  type AuthEmailMessage,
  type EmailSender,
} from "./email-auth";
import { handleFixtureMcp, handleFixtureOAuth } from "./fixture-mcp";
import { McpRpcError } from "./mcp-client";
import {
  buildOAuthFlowCookie,
  clearOAuthFlowCookie,
  OAUTH_FLOW_COOKIE_NAME,
  parseOAuthFlowToken,
  readCookieValue,
  renderOAuthResultHtml,
  unsealFlowState,
  verifyFlowCookieMatchesState,
} from "./mcp-oauth";
import {
  isDeviceTokenFormat,
  parseDeviceToken,
  resolveMasterKeyMaterial,
  sha256Hex,
} from "./secrets";
import {
  HttpError,
  isRecord,
  parseAuditQuery,
  parseLoginInput,
  parseOAuthClientInput,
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
  | "listSessions"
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
  | "invokeTool"
  | "listAuditCalls"
  | "queryToolCatalog"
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
  readonly authMode: "device-token" | "web-cookie" | "cloudflare-access" | "bearer" | "local-dev";
  readonly deviceId?: string;
  readonly allowedServers?: readonly string[];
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
    const fixtureResp = await tryHandleFixture(request, url, authEnv);
    if (fixtureResp) return fixtureResp;

    if (url.pathname === "/" && request.method === "GET") {
      return buildRootWelcome(url);
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true, service: "mcpfs" });
    }

    if (url.pathname === "/mcp" && request.method === "POST") {
      return await handleMcpEndpoint(request, url, resolveAccountStub);
    }

    if ((url.pathname === "/apps" || url.pathname === "/apps/") && request.method === "GET") {
      return await handleAppsPage(request, url, resolveAccountStub);
    }

    const authResp = await tryHandleAuthRoutes(request, url, authEnv, resolveAccountStub, options);
    if (authResp) return authResp;

    const apiResp = await tryHandleApiRoutes(request, url, authEnv, resolveAccountStub);
    if (apiResp) return apiResp;

    return buildNotFoundOrMethodNotAllowed(request, url);
  } catch (err) {
    return formatErrorResponse(err);
  }
}

async function tryHandleFixture(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
): Promise<Response | null> {
  if (url.pathname === "/_fixture/mcp") {
    if (!isFixtureEnabled(url, authEnv)) {
      throw new HttpError(404, "Not Found");
    }
    return handleFixtureMcp(request);
  }
  if (
    url.pathname.startsWith("/_fixture/oauth/") ||
    url.pathname.startsWith("/.well-known/oauth-authorization-server/_fixture/oauth")
  ) {
    if (!isFixtureEnabled(url, authEnv)) {
      throw new HttpError(404, "Not Found");
    }
    return handleFixtureOAuth(request);
  }
  return null;
}

async function tryHandleAuthRoutes(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
  options?: WorkerRuntimeOptions,
): Promise<Response | null> {
  if (url.pathname === "/api/auth/start" && request.method === "POST") {
    return handleAuthStart(request, url, authEnv, options);
  }
  if (url.pathname === "/auth/click" && request.method === "GET") {
    return handleAuthClick(url, resolveAccountStub, options);
  }
  if (url.pathname === "/auth/session" && request.method === "GET") {
    return handleWebSessionRedeem(url, resolveAccountStub);
  }
  if (url.pathname === "/api/auth/web-handoff" && request.method === "POST") {
    return handleWebHandoffCreate(request, url, authEnv, resolveAccountStub);
  }
  if (url.pathname === "/api/auth/logout" && request.method === "POST") {
    return handleWebLogout(request, url, authEnv, resolveAccountStub);
  }
  if (url.pathname === "/api/auth/complete" && request.method === "POST") {
    return handleAuthComplete(request, url, resolveAccountStub, options);
  }
  if (url.pathname === "/auth/mcp/start" && request.method === "GET") {
    return handleMcpOAuthStart(url, resolveAccountStub);
  }
  if (url.pathname === "/auth/mcp/callback" && request.method === "GET") {
    return handleMcpOAuthCallback(request, url, authEnv, resolveAccountStub);
  }
  if (url.pathname === "/api/auth/mcp/status" && request.method === "GET") {
    return handleMcpOAuthStatus(request, url, authEnv, resolveAccountStub);
  }
  return null;
}

async function tryHandleApiRoutes(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
): Promise<Response | null> {
  if (url.pathname === "/api/login" && request.method === "POST") {
    return handleLogin(request, url, authEnv, resolveAccountStub);
  }
  if (url.pathname === "/api/whoami" && request.method === "GET") {
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    return Response.json({
      ok: true,
      userId: auth.userId,
      authMode: auth.authMode,
      ...(auth.deviceId ? { deviceId: auth.deviceId } : {}),
      ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
    });
  }
  if (url.pathname === "/api/bootstrap" && request.method === "GET") {
    const auth = await authenticateDeviceToken(request, url, resolveAccountStub);
    const payload = unwrapDoResult(await auth.stub.bootstrap(auth.userId));
    if (auth.allowedServers !== undefined) {
      const allowed = new Set(auth.allowedServers);
      return Response.json({
        ...payload,
        servers: payload.servers.filter((srv) => allowed.has(srv.name)),
      });
    }
    return Response.json(payload);
  }
  if (url.pathname === "/api/audit" && request.method === "GET") {
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    const query = parseAuditQuery(url.searchParams);
    if (
      auth.allowedServers !== undefined &&
      query.server !== undefined &&
      !auth.allowedServers.includes(query.server)
    ) {
      throw new HttpError(403, `Device session is not allowed to view audit logs for server "${query.server}"`);
    }
    return Response.json(await auth.stub.listAuditCalls(query, auth.allowedServers));
  }
  if (url.pathname === "/api/rpc" && request.method === "POST") {
    const auth = await authenticateDeviceToken(request, url, resolveAccountStub);
    const rpcInput = parseRpcCallInput(await readJsonBody(request));
    const result = unwrapDoResult(
      await auth.stub.invokeTool(auth.userId, rpcInput, url.origin, {
        deviceId: auth.deviceId ?? "unknown",
        ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
      }),
    );
    return Response.json(result);
  }

  const serverResp = await tryHandleServerRoutes(request, url, authEnv, resolveAccountStub);
  if (serverResp) return serverResp;

  const syncResp = await tryHandleSyncRoutes(request, url, authEnv, resolveAccountStub);
  if (syncResp) return syncResp;

  const wsResp = await tryHandleWorkspaceRoutes(request, url, resolveAccountStub);
  if (wsResp) return wsResp;

  return tryHandleSessionRoutes(request, url, authEnv, resolveAccountStub);
}

async function handleLogin(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
): Promise<Response> {
  const identity = await authenticateControlPlane(request, authEnv, url);
  assertSubdomainMatchesUser(url.hostname, identity.user);
  const body = await readOptionalJsonBody(request);
  const loginInput = parseLoginInput(body);
  const stub = resolveAccountStub(identity.user);
  const session = unwrapDoResult(
    await stub.login(
      identity.user,
      loginInput.deviceName,
      loginInput.ttlSeconds,
      loginInput.allowedServers,
    ),
  );
  return Response.json({
    userId: session.userId,
    deviceId: session.deviceId,
    deviceName: session.deviceName,
    token: session.token,
    expiresAt: session.expiresAt,
    apiUrl: url.origin,
    ...(session.allowedServers !== undefined ? { allowedServers: session.allowedServers } : {}),
  });
}

async function tryHandleServerRoutes(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
): Promise<Response | null> {
  if (url.pathname === "/api/servers" && request.method === "GET") {
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    const res = await auth.stub.listServers();
    if (auth.allowedServers !== undefined) {
      const allowed = new Set(auth.allowedServers);
      return Response.json({
        ...res,
        servers: res.servers.filter((srv) => allowed.has(srv.name)),
      });
    }
    return Response.json(res);
  }

  const toolsMatch = /^\/api\/servers\/([^/]+)\/tools$/.exec(url.pathname);
  if (toolsMatch && request.method === "GET") {
    const serverName = parseServerPathParam(toolsMatch[1]);
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    if (auth.allowedServers !== undefined && !auth.allowedServers.includes(serverName)) {
      throw new HttpError(403, `Device session is not allowed to view tools for server "${serverName}"`);
    }
    const catalog = unwrapDoResult(
      await auth.stub.queryToolCatalog(
        auth.userId,
        { mode: "search", query: "", limit: 200 },
        url.origin,
        [serverName],
      ),
    );
    const hits = "tools" in catalog ? catalog.tools : [];
    const total = "totalMatches" in catalog ? catalog.totalMatches : hits.length;
    return Response.json({
      server: serverName,
      total,
      tools: hits.map((t) => ({
        name: t.tool,
        description: t.description,
      })),
    });
  }

  const oauthClientMatch = /^\/api\/servers\/([^/]+)\/oauth-client$/.exec(url.pathname);
  if (oauthClientMatch && request.method === "POST") {
    const serverName = parseServerPathParam(oauthClientMatch[1]);
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    const rawBody = await readJsonBody(request);
    const input = parseOAuthClientInput(rawBody);
    const returnTo = isRecord(rawBody) ? sanitizeWebReturnTo(rawBody.returnTo) : null;
    return Response.json(
      unwrapDoResult(
        await auth.stub.setServerOAuthClient(auth.userId, serverName, input, url.origin, returnTo),
      ),
    );
  }

  const signInMatch = /^\/api\/servers\/([^/]+)\/sign-in$/.exec(url.pathname);
  if (signInMatch && request.method === "POST") {
    const serverName = parseServerPathParam(signInMatch[1]);
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    const rawBody = await readOptionalJsonBody(request);
    const returnTo = isRecord(rawBody) ? sanitizeWebReturnTo(rawBody.returnTo) : null;
    return Response.json(
      unwrapDoResult(await auth.stub.prepareServerSignIn(auth.userId, serverName, url.origin, returnTo)),
    );
  }

  const serverMatch = /^\/api\/servers\/([^/]+)$/.exec(url.pathname);
  if (!serverMatch) return null;
  const serverName = parseServerPathParam(serverMatch[1]);

  if (request.method === "POST") {
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    const input = parseServerUpsertInput(serverName, await readJsonBody(request));
    return Response.json(unwrapDoResult(await auth.stub.upsertServer(auth.userId, input, url.origin)));
  }
  if (request.method === "DELETE") {
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    return Response.json(
      unwrapDoResult(await auth.stub.deleteServer(auth.userId, serverName, url.origin)),
    );
  }
  return null;
}

async function tryHandleSyncRoutes(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
): Promise<Response | null> {
  if (url.pathname === "/api/sync" && request.method === "POST") {
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    if (url.searchParams.get("async") === "1") {
      const idempotencyKey = request.headers.get("Idempotency-Key") ?? undefined;
      const enqueued = unwrapDoResult(
        await auth.stub.enqueueSync(auth.userId, url.origin, idempotencyKey),
      );
      return Response.json(enqueued, { status: 202 });
    }
    return Response.json(unwrapDoResult(await auth.stub.syncNow(auth.userId, url.origin)));
  }

  const syncOpMatch = /^\/api\/sync\/([^/]+)$/.exec(url.pathname);
  if (syncOpMatch && request.method === "GET") {
    const rawOpId = syncOpMatch[1];
    if (!rawOpId) throw new HttpError(400, "Missing operation id");
    const opId = decodePathParam(rawOpId, "operation id");
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    return Response.json(await auth.stub.getSyncOperation(opId));
  }
  return null;
}

async function tryHandleWorkspaceRoutes(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
): Promise<Response | null> {
  if (url.pathname === "/api/workspaces" && request.method === "GET") {
    const auth = await authenticateDeviceToken(request, url, resolveAccountStub);
    const workspaces = unwrapDoResult(await auth.stub.listWorkspaces(auth.userId));
    return Response.json({ workspaces });
  }

  const wsMatch = /^\/api\/workspaces\/([^/]+)$/.exec(url.pathname);
  if (!wsMatch) return null;
  const rawName = wsMatch[1];
  if (!rawName) throw new HttpError(400, "Missing workspace name");
  const wsName = parseWorkspaceName(decodePathParam(rawName, "workspace name"));

  if (request.method === "POST") {
    const auth = await authenticateDeviceToken(request, url, resolveAccountStub);
    return Response.json(unwrapDoResult(await auth.stub.ensureWorkspace(auth.userId, wsName)));
  }
  if (request.method === "DELETE") {
    const auth = await authenticateDeviceToken(request, url, resolveAccountStub);
    return Response.json(unwrapDoResult(await auth.stub.deleteWorkspace(wsName)));
  }
  return null;
}

async function tryHandleSessionRoutes(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
): Promise<Response | null> {
  if (url.pathname === "/api/sessions" && request.method === "GET") {
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    return Response.json(await auth.stub.listSessions());
  }

  if (url.pathname === "/api/sessions" && request.method === "DELETE") {
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    return Response.json(await auth.stub.revokeAllSessions());
  }

  const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
  if (sessionMatch && request.method === "DELETE") {
    const rawDeviceId = sessionMatch[1];
    if (!rawDeviceId) throw new HttpError(400, "Missing device id");
    const deviceId = decodePathParam(rawDeviceId, "device id");
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    return Response.json(unwrapDoResult(await auth.stub.revokeSession(deviceId)));
  }
  return null;
}

async function handleMcpOAuthStart(
  url: URL,
  resolveAccountStub: AccountStubResolver,
): Promise<Response> {
  const rawFlow = url.searchParams.get("flow") ?? "";
  const parsedFlow = parseOAuthFlowToken(rawFlow);
  if (!parsedFlow) {
    throw new HttpError(400, "Invalid or missing OAuth flow token");
  }
  assertSubdomainMatchesUser(url.hostname, parsedFlow.accountId);

  const stub = resolveAccountStub(parsedFlow.accountId);
  const opened = unwrapDoResult(
    await stub.openOAuthFlow(parsedFlow.accountId, parsedFlow.fullToken, url.origin),
  );
  const isHttps = url.protocol === "https:";
  return new Response(null, {
    status: 302,
    headers: {
      Location: opened.authorizeUrl,
      "Set-Cookie": buildOAuthFlowCookie(opened.cookieNonce, isHttps),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

async function handleMcpOAuthStatus(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
): Promise<Response> {
  const flowId = url.searchParams.get("flow")?.trim();
  if (!flowId) {
    throw new HttpError(400, "Missing flow query parameter");
  }
  const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
  return Response.json(
    unwrapDoResult(await auth.stub.getOAuthFlowStatus(flowId, auth.allowedServers)),
  );
}

async function handleMcpOAuthCallback(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
): Promise<Response> {
  const isHttps = url.protocol === "https:";
  const clearCookie = clearOAuthFlowCookie(isHttps);
  const oauthError = url.searchParams.get("error");
  const code = url.searchParams.get("code");
  const rawState = url.searchParams.get("state") ?? "";

  if (!rawState || (!oauthError && !code)) {
    return oauthHtmlResponse(400, clearCookie, {
      ok: false,
      title: "Sign-in cancelled",
      message: oauthError
        ? `The MCP provider declined sign-in (${oauthError}).`
        : "Missing OAuth authorization code or state.",
    });
  }

  const masterKey = resolveMasterKeyMaterial(authEnv.MCPFS_MASTER_KEY, url.hostname);
  const state = await unsealFlowState(rawState, masterKey);
  if (!state) {
    return oauthHtmlResponse(400, clearCookie, {
      ok: false,
      title: "Sign-in expired",
      message: "This OAuth state is invalid or has expired. Start sign-in again.",
    });
  }

  assertSubdomainMatchesUser(url.hostname, state.accountId);

  const cookieNonce = readCookieValue(request.headers.get("Cookie"), OAUTH_FLOW_COOKIE_NAME);
  const cookieValid = await verifyFlowCookieMatchesState(cookieNonce, state.nonceHash);
  if (!cookieValid || !cookieNonce) {
    return oauthHtmlResponse(403, clearCookie, {
      ok: false,
      title: "Sign-in blocked",
      message: "This sign-in callback did not match the browser session that started it.",
    });
  }

  const stub = resolveAccountStub(state.accountId);
  const cookieNonceHash = await sha256Hex(cookieNonce);
  const result = await stub.completeOAuthFlow(state.accountId, {
    flowHash: state.flowHash,
    cookieNonceHash,
    code: code ?? "",
    selfOrigin: url.origin,
    ...(oauthError ? { oauthError } : {}),
  });
  if (!result.ok) {
    const returnTo =
      result.extra && typeof result.extra.returnTo === "string"
        ? sanitizeWebReturnTo(result.extra.returnTo)
        : null;
    if (returnTo === "/apps") {
      return new Response(null, {
        status: 302,
        headers: {
          Location: `/apps?error=${encodeURIComponent(result.error)}`,
          "Set-Cookie": clearCookie,
          "Cache-Control": "no-store",
        },
      });
    }
    return oauthHtmlResponse(result.status, clearCookie, {
      ok: false,
      title: oauthError ? "Sign-in cancelled" : "Sign-in failed",
      message: result.error,
    });
  }

  if (sanitizeWebReturnTo(result.value.returnTo) === "/apps") {
    return new Response(null, {
      status: 302,
      headers: {
        Location: `/apps?connected=${encodeURIComponent(result.value.serverName)}`,
        "Set-Cookie": clearCookie,
        "Cache-Control": "no-store",
      },
    });
  }

  const toolsSummary =
    result.value.toolsCount !== undefined ? `, ${result.value.toolsCount} tool(s) synced` : "";
  return oauthHtmlResponse(200, clearCookie, {
    ok: true,
    title: "Connected",
    message: `Server "${result.value.serverName}" is now signed in (grant generation ${result.value.generation}${toolsSummary}). You can close this tab.`,
  });
}

function oauthHtmlResponse(
  status: number,
  setCookie: string,
  page: { readonly ok: boolean; readonly title: string; readonly message: string },
): Response {
  return new Response(renderOAuthResultHtml(page), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": setCookie,
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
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
    : input.web
      ? buildWebMagicLinkUrl(url.origin, challenge.email, challenge.code)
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

async function handleAuthClick(
  url: URL,
  resolveAccountStub: AccountStubResolver,
  options?: WorkerRuntimeOptions,
): Promise<Response> {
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

  const rawEmail = url.searchParams.get("email");
  if (rawEmail !== null && rawEmail.trim() !== "") {
    const email = parseNormalizedEmail(rawEmail);
    const directory = requireDirectoryStub(options);
    const verified = unwrapDoResult(await directory.verifyChallenge(email, code));
    if (verified.status === "needs_username") {
      const qs = new URLSearchParams({
        claim: verified.claimToken,
        suggested: verified.suggestedUsername,
      });
      return new Response(null, {
        status: 302,
        headers: {
          Location: `/apps?${qs.toString()}`,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      });
    }
    return redirectOrSetWebSession(url, resolveAccountStub, verified.username);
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

async function handleWebHandoffCreate(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
): Promise<Response> {
  const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
  assertUnscopedDeviceSession(auth);
  const result = unwrapDoResult(
    await auth.stub.webHandoff(auth.userId, {
      mode: "create",
      selfOrigin: url.origin,
      hostname: url.hostname,
    }),
  );
  if (!("webLoginUrl" in result)) {
    throw new HttpError(500, "Unexpected web handoff result");
  }
  return Response.json(result);
}

async function handleWebSessionRedeem(
  url: URL,
  resolveAccountStub: AccountStubResolver,
): Promise<Response> {
  const rawToken = url.searchParams.get("t") ?? "";
  const parsed = parseWebHandoffToken(rawToken);
  if (!parsed) {
    throw new HttpError(401, "Web sign-in link is invalid, expired, or already used");
  }
  assertSubdomainMatchesUser(url.hostname, parsed.userId);
  const stub = resolveAccountStub(parsed.userId);
  const redeemed = unwrapDoResult(
    await stub.webHandoff(parsed.userId, {
      mode: "redeem",
      handoffToken: parsed.fullToken,
      deviceName: "Web browser",
    }),
  );
  if (!("token" in redeemed)) {
    throw new HttpError(500, "Unexpected web handoff redemption result");
  }
  const isHttps = url.protocol === "https:";
  return new Response(null, {
    status: 302,
    headers: {
      Location: "/apps",
      "Set-Cookie": buildSessionCookie(redeemed.token, isHttps),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

async function handleWebLogout(
  request: Request,
  url: URL,
  authEnv: ControlPlaneAuthEnv,
  resolveAccountStub: AccountStubResolver,
): Promise<Response> {
  const isHttps = url.protocol === "https:";
  const clearCookie = clearSessionCookie(isHttps);
  const cookieToken = readCookieValue(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (cookieToken && isDeviceTokenFormat(cookieToken)) {
    assertCookieCsrf(request, url);
  }
  try {
    const auth = await authenticateDeviceOrControlPlane(request, authEnv, url, resolveAccountStub);
    assertUnscopedDeviceSession(auth);
    if (auth.deviceId) {
      await auth.stub.revokeSession(auth.deviceId);
    }
  } catch (err) {
    if (!(err instanceof HttpError) || err.status !== 401) {
      throw err;
    }
  }
  return Response.json(
    { ok: true },
    {
      headers: {
        "Set-Cookie": clearCookie,
        "Cache-Control": "no-store",
      },
    },
  );
}

async function handleAppsPage(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
): Promise<Response> {
  const cookieToken = readCookieValue(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  let authenticated = false;
  let username: string | null = null;
  let deviceId: string | null = null;

  if (cookieToken && isDeviceTokenFormat(cookieToken)) {
    const parsed = parseDeviceToken(cookieToken);
    if (parsed) {
      const tenant = extractTenantSubdomain(url.hostname);
      if (tenant === null || tenant === parsed.userId) {
        const stub = resolveAccountStub(parsed.userId);
        const verified = await stub.verifyDeviceToken(parsed.fullToken);
        if (verified && verified.allowedServers === undefined) {
          assertSubdomainMatchesUser(url.hostname, verified.userId);
          if (tenant === null && isPublicDomainHost(url.hostname)) {
            const handoff = unwrapDoResult(
              await stub.webHandoff(verified.userId, {
                mode: "create",
                selfOrigin: url.origin,
                hostname: url.hostname,
              }),
            );
            if ("webLoginUrl" in handoff) {
              return new Response(null, {
                status: 302,
                headers: {
                  Location: handoff.webLoginUrl,
                  "Cache-Control": "no-store",
                },
              });
            }
          }
          authenticated = true;
          username = verified.userId;
          deviceId = verified.deviceId;
        }
      }
    }
  }

  const rawTab = url.searchParams.get("tab");
  const initialTab = rawTab === "devices" || rawTab === "activity" ? rawTab : "apps";
  const webOrigin = username ? resolveAccountWebOrigin(url.origin, url.hostname, username) : null;
  const html = renderAppsHtml({
    authenticated,
    username,
    deviceId,
    mcpUrl: webOrigin ? `${webOrigin}/mcp` : null,
    origin: url.origin,
    initialTab,
    initialConnected: url.searchParams.get("connected"),
    initialError: url.searchParams.get("error"),
    initialClaimToken: url.searchParams.get("claim"),
    initialSuggestedUsername: url.searchParams.get("suggested"),
  });
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline' https://ui-sdk.dev; style-src 'self' 'unsafe-inline' https://ui-sdk.dev; connect-src 'self'; frame-ancestors 'none'",
    },
  });
}

async function redirectOrSetWebSession(
  url: URL,
  resolveAccountStub: AccountStubResolver,
  username: string,
): Promise<Response> {
  const stub = resolveAccountStub(username);
  const tenant = extractTenantSubdomain(url.hostname);
  if (isPublicDomainHost(url.hostname) && tenant !== username) {
    const handoff = unwrapDoResult(
      await stub.webHandoff(username, {
        mode: "create",
        selfOrigin: url.origin,
        hostname: url.hostname,
      }),
    );
    if ("webLoginUrl" in handoff) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: handoff.webLoginUrl,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      });
    }
  }

  const session = unwrapDoResult(
    await stub.login(username, "Web browser", WEB_SESSION_TTL_SECONDS, undefined, "web"),
  );
  const isHttps = url.protocol === "https:";
  return new Response(null, {
    status: 302,
    headers: {
      Location: "/apps",
      "Set-Cookie": buildSessionCookie(session.token, isHttps),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

async function finishWebAuthComplete(
  url: URL,
  resolveAccountStub: AccountStubResolver,
  username: string,
): Promise<Response> {
  const stub = resolveAccountStub(username);
  const tenant = extractTenantSubdomain(url.hostname);
  if (isPublicDomainHost(url.hostname) && tenant !== username) {
    const handoff = unwrapDoResult(
      await stub.webHandoff(username, {
        mode: "create",
        selfOrigin: url.origin,
        hostname: url.hostname,
      }),
    );
    if ("webLoginUrl" in handoff) {
      return Response.json({
        status: "authenticated",
        username,
        redirectUrl: handoff.webLoginUrl,
      });
    }
  }
  const session = unwrapDoResult(
    await stub.login(username, "Web browser", WEB_SESSION_TTL_SECONDS, undefined, "web"),
  );
  const isHttps = url.protocol === "https:";
  return Response.json(
    {
      status: "authenticated",
      username,
      redirectUrl: "/apps",
    },
    {
      headers: {
        "Set-Cookie": buildSessionCookie(session.token, isHttps),
        "Cache-Control": "no-store",
      },
    },
  );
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

    if (input.web) {
      return finishWebAuthComplete(url, resolveAccountStub, verified.username);
    }

    const stub = resolveAccountStub(verified.username);
    const session = unwrapDoResult(
      await stub.login(verified.username, input.deviceName, undefined, input.allowedServers),
    );
    const { servers } = await stub.listServers();
    return Response.json({
      status: "authenticated",
      username: verified.username,
      accountUrl: resolveAccountUrl(url, verified.username),
      apiBase: `${url.origin}/api`,
      token: session.token,
      expiresAt: session.expiresAt,
      ...(session.allowedServers !== undefined ? { allowedServers: session.allowedServers } : {}),
      servers,
    });
  }

  const claimed = unwrapDoResult(await directory.claimUsername(input.claimToken, input.username));
  if (input.web) {
    return finishWebAuthComplete(url, resolveAccountStub, claimed.username);
  }

  const stub = resolveAccountStub(claimed.username);
  const session = unwrapDoResult(
    await stub.login(claimed.username, input.deviceName, undefined, input.allowedServers),
  );
  return Response.json({
    status: "authenticated",
    username: claimed.username,
    accountUrl: resolveAccountUrl(url, claimed.username),
    apiBase: `${url.origin}/api`,
    token: session.token,
    expiresAt: session.expiresAt,
    ...(session.allowedServers !== undefined ? { allowedServers: session.allowedServers } : {}),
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

function assertUnscopedDeviceSession(auth: AuthenticatedContext): void {
  if (auth.allowedServers !== undefined) {
    throw new HttpError(
      403,
      "Scoped device session is not allowed to perform administrative actions",
      undefined,
      "scoped_session_forbidden",
    );
  }
}

function assertSubdomainMatchesUser(hostname: string, userId: string): void {
  const tenantSubdomain = extractTenantSubdomain(hostname);
  if (tenantSubdomain !== null && tenantSubdomain !== userId) {
    throw new HttpError(
      403,
      `Forbidden: authenticated user "${userId}" does not match subdomain "${tenantSubdomain}"`,
    );
  }
}

async function authenticateDeviceToken(
  request: Request,
  url: URL,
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
  assertSubdomainMatchesUser(url.hostname, verified.userId);
  return {
    userId: verified.userId,
    authMode: "device-token",
    deviceId: verified.deviceId,
    ...(verified.allowedServers !== undefined ? { allowedServers: verified.allowedServers } : {}),
    stub,
  };
}

async function authenticateWebCookie(
  request: Request,
  cookieToken: string,
  url: URL,
  resolveAccountStub: AccountStubResolver,
): Promise<AuthenticatedContext> {
  assertCookieCsrf(request, url);
  const parsed = parseDeviceToken(cookieToken);
  if (!parsed) {
    throw new HttpError(401, "Invalid web session cookie");
  }
  const stub = resolveAccountStub(parsed.userId);
  const verified = await stub.verifyDeviceToken(parsed.fullToken);
  if (!verified) {
    throw new HttpError(401, "Invalid, expired, or revoked web session");
  }
  assertSubdomainMatchesUser(url.hostname, verified.userId);
  return {
    userId: verified.userId,
    authMode: "web-cookie",
    deviceId: verified.deviceId,
    ...(verified.allowedServers !== undefined ? { allowedServers: verified.allowedServers } : {}),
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
    return authenticateDeviceToken(request, url, resolveAccountStub);
  }
  const cookieToken = readCookieValue(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
  if (cookieToken && isDeviceTokenFormat(cookieToken)) {
    return authenticateWebCookie(request, cookieToken, url, resolveAccountStub);
  }
  const identity = await authenticateControlPlane(request, authEnv, url);
  assertSubdomainMatchesUser(url.hostname, identity.user);
  return {
    userId: identity.user,
    authMode: identity.authMode,
    stub: resolveAccountStub(identity.user),
  };
}

function parseServerPathParam(rawName: string | undefined): string {
  if (!rawName) throw new HttpError(400, "Missing server name");
  return parseValidName(decodePathParam(rawName, "server name"), "server name");
}

const EXACT_ROUTE_METHODS: Readonly<Record<string, readonly string[]>> = {
  "/": ["GET"],
  "/health": ["GET"],
  "/mcp": ["POST"],
  "/apps": ["GET"],
  "/apps/": ["GET"],
  "/api/auth/start": ["POST"],
  "/auth/click": ["GET"],
  "/auth/session": ["GET"],
  "/api/auth/web-handoff": ["POST"],
  "/api/auth/logout": ["POST"],
  "/api/auth/complete": ["POST"],
  "/auth/mcp/start": ["GET"],
  "/auth/mcp/callback": ["GET"],
  "/api/auth/mcp/status": ["GET"],
  "/api/login": ["POST"],
  "/api/whoami": ["GET"],
  "/api/bootstrap": ["GET"],
  "/api/audit": ["GET"],
  "/api/rpc": ["POST"],
  "/api/servers": ["GET"],
  "/api/sync": ["POST"],
  "/api/workspaces": ["GET"],
  "/api/sessions": ["GET", "DELETE"],
};

const PATTERN_ROUTE_METHODS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^\/api\/servers\/[^/]+\/tools$/, ["GET"]],
  [/^\/api\/servers\/[^/]+\/oauth-client$/, ["POST"]],
  [/^\/api\/servers\/[^/]+\/sign-in$/, ["POST"]],
  [/^\/api\/servers\/[^/]+$/, ["POST", "DELETE"]],
  [/^\/api\/sync\/[^/]+$/, ["GET"]],
  [/^\/api\/workspaces\/[^/]+$/, ["POST", "DELETE"]],
  [/^\/api\/sessions\/[^/]+$/, ["DELETE"]],
];

function resolveAllowedMethodsForPath(pathname: string): readonly string[] | null {
  const exact = EXACT_ROUTE_METHODS[pathname];
  if (exact) return exact;
  for (const [pattern, methods] of PATTERN_ROUTE_METHODS) {
    if (pattern.test(pathname)) return methods;
  }
  return null;
}

const DEFAULT_DOCS_DOMAIN = "mcpfs.leostera.dev";
const EXAMPLE_MCP_DOMAIN = "mcp.linear.app";

async function handleMcpEndpoint(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
): Promise<Response> {
  try {
    const auth = await authenticateDeviceToken(request, url, resolveAccountStub);
    return handleSelfMcpRequest(request, url, auth);
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) {
      return Response.json(
        { error: err.message },
        {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer realm="mcpfs"' },
        },
      );
    }
    throw err;
  }
}

function buildRootWelcome(url: URL): Response {
  const account = extractTenantSubdomain(url.hostname);
  const docsOrigin = `https://${DEFAULT_DOCS_DOMAIN}`;
  return Response.json({
    service: "mcpfs",
    ...(account ? { account } : {}),
    tagline: "self-hostable mcpfs for all your agents",
    description:
      "Use mcpfs-cli to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.",
    docs: docsOrigin,
    llmsTxt: `${docsOrigin}/llms.txt`,
    setupGuide: `${docsOrigin}/setup.md`,
    getStarted: ["npx mcpfs-cli setup", `mcpfs add linear https://${EXAMPLE_MCP_DOMAIN}/mcp`],
    usage: 'import linear from "/Volumes/mcpfs/servers/linear"; await linear.listIssues();',
  });
}

function buildNotFoundOrMethodNotAllowed(request: Request, url: URL): Response {
  const allow = resolveAllowedMethodsForPath(url.pathname);
  if (allow) {
    return Response.json(
      {
        error: "Method Not Allowed",
        method: request.method,
        path: url.pathname,
        allow,
      },
      {
        status: 405,
        headers: { Allow: allow.join(", ") },
      },
    );
  }
  return Response.json(
    {
      error: "Not Found",
      path: url.pathname,
    },
    { status: 404 },
  );
}

function formatErrorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    return Response.json(
      {
        error: err.message,
        ...(err.errorCode !== undefined ? { code: err.errorCode } : {}),
        ...(err.extra ?? {}),
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
      { status: err.status },
    );
  }
  if (err instanceof McpRpcError) {
    return Response.json({ error: err.message, code: err.code }, { status: 502 });
  }
  const message = err instanceof Error ? err.message : String(err);
  return Response.json({ error: message }, { status: 500 });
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
  throw new HttpError(res.status, res.error, res.details, res.errorCode, res.extra);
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
