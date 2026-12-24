import { Hono } from "hono";
import { resolveAccountProfileSharded } from "../account/identity/sharded-auth.js";
import {
  ACCOUNT_HINT_COOKIE_NAME,
  appendClearWebSessionCookies,
  appendWebSessionCookies,
  buildAccountHintCookie,
  extractSessionRequestMeta,
  parseAccountHintCookie,
  resolveAccountWebOrigin,
} from "../account/web-auth.js";
import { authenticateControlPlane } from "../auth.js";
import { parseCodeRunInput, runAccountCodemode } from "../codemode-runner.js";
import { buildConnectorOAuthCallbackUrl } from "../connectors/oauth.js";
import { findCuratedAppByUrl, serializeCatalogEntry } from "../account/catalog/apps-catalog.js";
import { serializeConnectorTemplatesForClient } from "../connectors/registry.js";
import { resolveAccountUrl, resolvePublicDomain } from "../email-auth.js";
import { readCookieValue } from "../mcp-oauth.js";
import {
  HttpError,
  isRecord,
  MAX_UPSTREAM_UPLOAD_BYTES,
  parseAuditQuery,
  parseLoginInput,
  parseOAuthClientInput,
  parseRpcCallInput,
  parseServerUpsertInput,
  parseUpstreamResourceRequest,
} from "../types.js";
import {
  isSessionScoped,
  isWorkspaceAllowed,
  parseUpdateSessionScopeInput,
} from "../auth.js";
import { buildInternalSyncStreamRequest } from "../account/mcp/sync-stream.js";
import { trackEvent } from "../account/identity/analytics.js";
import {
  assertSubdomainMatchesUser,
  assertUnscopedDeviceSession,
  authenticateContextDeviceOrControlPlane,
  authenticateContextDeviceOrWebCookie,
  authenticateDeviceToken,
  decodePathParam,
  isBrowserWebAuthMode,
  DEFAULT_APP_PATH,
  normalizeAppReturnTo,
  parseServerPathParam,
  readJsonBody,
  readOptionalJsonBody,
  resolveControlPlaneAccountIdentity,
  resolveWebSessionForPage,
  unwrapDoResult,
  type McpfsAppEnv,
} from "./context.js";

export function createApiRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.get("/api/me", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const nextPath = normalizeAppReturnTo(url.searchParams.get("next")) ?? DEFAULT_APP_PATH;
    const authEnv = c.get("authEnv");
    const runtimeOptions = c.get("runtimeOptions");
    const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);
    const session = await resolveWebSessionForPage(
      c.req.raw,
      url,
      resolveAccountStub,
      nextPath,
      publicDomain,
      authEnv,
      runtimeOptions,
    );
    if (!session.authenticated) {
      return Response.json(
        { authenticated: false },
        { status: 200, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    const webOrigin = resolveAccountWebOrigin(url.origin, url.hostname, session.username, publicDomain);
    let email: string | undefined = session.email;
    let createdAt: string | undefined;
    try {
      const accountStub = resolveAccountStub(session.username);
      const ownershipFn = accountStub.ownership;
      if (ownershipFn) {
        const profile = await resolveAccountProfileSharded(session.username, {
          ownership: (action) => Reflect.apply(ownershipFn, accountStub, [action]),
        });
        if (profile) {
          email = profile.email;
          createdAt = profile.createdAt;
        }
      } else if (runtimeOptions?.resolveDirectoryStub) {
        const dir = runtimeOptions.resolveDirectoryStub();
        const profile = await dir.getAccountProfile?.(session.username);
        if (profile) {
          email = profile.email;
          createdAt = profile.createdAt;
        }
      }
    } catch {
      // Account profile enrichment is best-effort.
    }
    const headers = new Headers({ "Cache-Control": "private, no-store" });
    const isHttps = url.protocol === "https:";
    if (session.authMode === "web-cookie") {
      if (session.renewedSessionToken) {
        appendWebSessionCookies(headers, {
          token: session.renewedSessionToken,
          username: session.username,
          hostname: url.hostname,
          isHttps,
          publicDomain,
        });
      } else {
        const existingHint = parseAccountHintCookie(
          readCookieValue(c.req.raw.headers.get("Cookie"), ACCOUNT_HINT_COOKIE_NAME),
        );
        if (existingHint !== session.username) {
          const hintCookie = buildAccountHintCookie(
            session.username,
            url.hostname,
            isHttps,
            undefined,
            publicDomain,
          );
          if (hintCookie) {
            headers.append("Set-Cookie", hintCookie);
          }
        }
      }
    }
    return Response.json(
      {
        authenticated: true,
        authMode: session.authMode,
        username: session.username,
        ...(session.deviceId ? { deviceId: session.deviceId } : {}),
        ...(email ? { email } : {}),
        ...(createdAt ? { createdAt } : {}),
        accountUrl: resolveAccountUrl(url, session.username, publicDomain),
        mcpUrl: `${webOrigin}/mcp`,
        ...(session.handoffRedirectUrl ? { handoffUrl: session.handoffRedirectUrl } : {}),
      },
      { headers },
    );
  });

  app.post("/api/login", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);
    const identity = await authenticateControlPlane(c.req.raw, authEnv, url);
    const resolved = await resolveControlPlaneAccountIdentity(
      identity,
      resolveAccountStub,
      c.get("runtimeOptions"),
    );
    assertSubdomainMatchesUser(url.hostname, resolved.username, publicDomain);
    const body = await readOptionalJsonBody(c.req.raw);
    const loginInput = parseLoginInput(body);
    const stub = resolveAccountStub(resolved.username);
    const meta = extractSessionRequestMeta(c.req.raw);
    const session = unwrapDoResult(
      await stub.login(
        resolved.username,
        loginInput.deviceName,
        loginInput.ttlSeconds,
        loginInput.allowedServers,
        "cli",
        meta,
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
  });

  app.get("/api/whoami", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    return Response.json({
      ok: true,
      userId: auth.userId,
      authMode: auth.authMode,
      ...(auth.deviceId ? { deviceId: auth.deviceId } : {}),
      ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
      ...(auth.allowedSkills !== undefined ? { allowedSkills: auth.allowedSkills } : {}),
      ...(auth.allowedWorkspaces !== undefined ? { allowedWorkspaces: auth.allowedWorkspaces } : {}),
    });
  });

  app.get("/api/bootstrap", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
    const auth = await authenticateDeviceToken(c.req.raw, url, resolveAccountStub);
    const payload = unwrapDoResult(await auth.stub.bootstrap(auth.userId));
    trackEvent(options?.analytics, {
      event: "device_event",
      action: "bootstrap",
      clientKind: "cli",
    });
    if (
      isSessionScoped(auth) ||
      auth.allowedServers !== undefined ||
      auth.allowedSkills !== undefined ||
      auth.allowedWorkspaces !== undefined
    ) {
      const allowedServers =
        auth.allowedServers !== undefined ? new Set(auth.allowedServers) : null;
      return Response.json({
        ...payload,
        ...(auth.allowedSkills !== undefined
          ? {
              // Git tokens grant repo-wide write access to u-*-skills and u-*-home; never hand out
              // an unscoped Git token when allowedSkills restricts this session.
              skillsRepo: {
                ...payload.skillsRepo,
                token: "",
              },
              ...(payload.homeRepo
                ? {
                    homeRepo: {
                      ...payload.homeRepo,
                      token: "",
                    },
                  }
                : {}),
            }
          : {}),
        ...(allowedServers
          ? { servers: payload.servers.filter((srv) => allowedServers.has(srv.name)) }
          : {}),
        ...(auth.allowedWorkspaces !== undefined
          ? {
              workspaces: payload.workspaces.filter((ws) =>
                isWorkspaceAllowed(auth.allowedWorkspaces, ws.name),
              ),
            }
          : {}),
      });
    }
    return Response.json(payload);
  });

  app.get("/api/audit", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    const query = parseAuditQuery(url.searchParams);
    if (
      auth.allowedServers !== undefined &&
      query.server !== undefined &&
      !auth.allowedServers.includes(query.server)
    ) {
      throw new HttpError(
        403,
        `Device session is not allowed to view audit logs for server "${query.server}"`,
      );
    }
    return Response.json(await auth.stub.listAuditCalls(query, auth.allowedServers));
  });

  app.get("/api/audit/:id", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const id = decodePathParam(c.req.param("id"), "activity id");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    return Response.json(unwrapDoResult(await auth.stub.getAuditCall(id, auth.allowedServers)));
  });

  app.post("/api/rpc", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
    const auth = await authenticateDeviceToken(c.req.raw, url, resolveAccountStub);
    const rpcInput = parseRpcCallInput(await readJsonBody(c.req.raw));
    const requestMeta = extractSessionRequestMeta(c.req.raw);
    const startedAt = Date.now();
    try {
      const result = unwrapDoResult(
        await auth.stub.invokeTool(auth.userId, rpcInput, url.origin, {
          deviceId: auth.deviceId ?? "unknown",
          ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
          requestMeta,
        }),
      );
      trackEvent(options?.analytics, {
        event: "tool_call",
        server: rpcInput.server,
        tool: rpcInput.tool,
        transport: "cli",
        status: "ok",
        durationMs: Date.now() - startedAt,
      });
      return Response.json(result);
    } catch (err) {
      const status =
        err instanceof HttpError && err.status === 401
          ? "needs_sign_in"
          : err instanceof HttpError && err.status === 403
            ? "forbidden"
            : "error";
      trackEvent(options?.analytics, {
        event: "tool_call",
        server: rpcInput.server,
        tool: rpcInput.tool,
        transport: "cli",
        status,
        durationMs: Date.now() - startedAt,
      });
      throw err;
    }
  });

  app.post("/api/resources", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateDeviceToken(c.req.raw, url, resolveAccountStub);
    const resourceReq = parseUpstreamResourceRequest(await readJsonBody(c.req.raw));
    const requestMeta = extractSessionRequestMeta(c.req.raw);
    if (typeof auth.stub.invokeResource !== "function") {
      throw new HttpError(501, "Upstream resource proxy is not available on this AccountStub");
    }
    const result = unwrapDoResult(
      await auth.stub.invokeResource(auth.userId, resourceReq, url.origin, {
        deviceId: auth.deviceId ?? "unknown",
        ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
        requestMeta,
      }),
    );
    return Response.json(result);
  });

  app.post("/api/uploads", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateDeviceToken(c.req.raw, url, resolveAccountStub);
    if (typeof auth.stub.invokeUpload !== "function") {
      throw new HttpError(501, "Upstream file upload proxy is not available on this AccountStub");
    }
    const server = c.req.raw.headers.get("x-mcpfs-server")?.trim() ?? "";
    const uploadUrl = c.req.raw.headers.get("x-mcpfs-upload-url")?.trim() ?? "";
    if (!server) throw new HttpError(400, "Missing required 'X-MCPFS-Server' header");
    if (!uploadUrl) throw new HttpError(400, "Missing required 'X-MCPFS-Upload-Url' header");
    const rawMethod = (c.req.raw.headers.get("x-mcpfs-upload-method")?.trim() || "PUT").toUpperCase();
    if (rawMethod !== "PUT" && rawMethod !== "POST") {
      throw new HttpError(400, "Header 'X-MCPFS-Upload-Method' must be PUT or POST");
    }
    const callerHeaders: Record<string, string> = {};
    const rawExtra = c.req.raw.headers.get("x-mcpfs-upload-headers");
    if (rawExtra) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawExtra);
      } catch {
        throw new HttpError(400, "Header 'X-MCPFS-Upload-Headers' must be valid JSON");
      }
      if (!isRecord(parsed)) {
        throw new HttpError(400, "Header 'X-MCPFS-Upload-Headers' must be a JSON object");
      }
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") {
          callerHeaders[k] = v;
        }
      }
    }
    const contentType = c.req.raw.headers.get("content-type");
    if (contentType && !Object.keys(callerHeaders).some((k) => k.toLowerCase() === "content-type")) {
      callerHeaders["Content-Type"] = contentType;
    }
    const contentLengthHeader = c.req.raw.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredLen = Number(contentLengthHeader);
      if (Number.isFinite(declaredLen) && declaredLen > MAX_UPSTREAM_UPLOAD_BYTES) {
        throw new HttpError(413, `Upload payload exceeds maximum size of ${MAX_UPSTREAM_UPLOAD_BYTES} bytes`);
      }
    }
    const body = await c.req.raw.arrayBuffer();
    if (body.byteLength > MAX_UPSTREAM_UPLOAD_BYTES) {
      throw new HttpError(413, `Upload payload exceeds maximum size of ${MAX_UPSTREAM_UPLOAD_BYTES} bytes`);
    }
    const requestMeta = extractSessionRequestMeta(c.req.raw);
    const result = unwrapDoResult(
      await auth.stub.invokeUpload(
        auth.userId,
        {
          server,
          uploadUrl,
          method: rawMethod,
          headers: callerHeaders,
          body,
        },
        url.origin,
        {
          deviceId: auth.deviceId ?? "unknown",
          ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
          requestMeta,
        },
      ),
    );
    return new Response(result.body, {
      status: result.status,
      headers: result.contentType ? { "Content-Type": result.contentType } : undefined,
    });
  });

  app.post("/api/uploads", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateDeviceToken(c.req.raw, url, resolveAccountStub);
    if (typeof auth.stub.invokeUpload !== "function") {
      throw new HttpError(501, "Upstream file upload proxy is not available on this AccountStub");
    }
    const server = c.req.raw.headers.get("x-mcpfs-server")?.trim() ?? "";
    const uploadUrl = c.req.raw.headers.get("x-mcpfs-upload-url")?.trim() ?? "";
    if (!server) throw new HttpError(400, "Missing required 'X-MCPFS-Server' header");
    if (!uploadUrl) throw new HttpError(400, "Missing required 'X-MCPFS-Upload-Url' header");
    const rawMethod = (c.req.raw.headers.get("x-mcpfs-upload-method")?.trim() || "PUT").toUpperCase();
    if (rawMethod !== "PUT" && rawMethod !== "POST") {
      throw new HttpError(400, "Header 'X-MCPFS-Upload-Method' must be PUT or POST");
    }
    const callerHeaders: Record<string, string> = {};
    const rawExtra = c.req.raw.headers.get("x-mcpfs-upload-headers");
    if (rawExtra) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawExtra);
      } catch {
        throw new HttpError(400, "Header 'X-MCPFS-Upload-Headers' must be valid JSON");
      }
      if (!isRecord(parsed)) {
        throw new HttpError(400, "Header 'X-MCPFS-Upload-Headers' must be a JSON object");
      }
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") {
          callerHeaders[k] = v;
        }
      }
    }
    const contentType = c.req.raw.headers.get("content-type");
    if (contentType && !Object.keys(callerHeaders).some((k) => k.toLowerCase() === "content-type")) {
      callerHeaders["Content-Type"] = contentType;
    }
    const contentLengthHeader = c.req.raw.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredLen = Number(contentLengthHeader);
      if (Number.isFinite(declaredLen) && declaredLen > MAX_UPSTREAM_UPLOAD_BYTES) {
        throw new HttpError(413, `Upload payload exceeds maximum size of ${MAX_UPSTREAM_UPLOAD_BYTES} bytes`);
      }
    }
    const body = await c.req.raw.arrayBuffer();
    if (body.byteLength > MAX_UPSTREAM_UPLOAD_BYTES) {
      throw new HttpError(413, `Upload payload exceeds maximum size of ${MAX_UPSTREAM_UPLOAD_BYTES} bytes`);
    }
    const requestMeta = extractSessionRequestMeta(c.req.raw);
    const result = unwrapDoResult(
      await auth.stub.invokeUpload(
        auth.userId,
        {
          server,
          uploadUrl,
          method: rawMethod,
          headers: callerHeaders,
          body,
        },
        url.origin,
        {
          deviceId: auth.deviceId ?? "unknown",
          ...(auth.allowedServers !== undefined ? { allowedServers: auth.allowedServers } : {}),
          requestMeta,
        },
      ),
    );
    return new Response(result.body, {
      status: result.status,
      headers: result.contentType ? { "Content-Type": result.contentType } : undefined,
    });
  });

  app.post("/api/run", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const runtimeOptions = c.get("runtimeOptions");
    const auth = await authenticateContextDeviceOrWebCookie(c);
    const input = parseCodeRunInput(await readJsonBody(c.req.raw));
    const requestMeta = extractSessionRequestMeta(c.req.raw);
    const startedAt = Date.now();
    const outcome = await runAccountCodemode({
      loader: runtimeOptions?.loader,
      auth,
      input,
      selfOrigin: url.origin,
      requestMeta,
    });
    trackEvent(runtimeOptions?.analytics, {
      event: "run_code",
      status: outcome.ok
        ? "ok"
        : outcome.code === "max_tool_calls_exceeded"
          ? "cap_exceeded"
          : "error",
      durationMs: Date.now() - startedAt,
      subToolCalls: outcome.toolCalls,
    });
    const status = !outcome.ok && outcome.code === "loader_unavailable" ? 503 : 200;
    return Response.json(outcome, {
      status,
      headers: { "Cache-Control": "no-store" },
    });
  });

  app.get("/api/connectors/templates", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    const runtimeOptions = c.get("runtimeOptions");
    const accountOAuthProviders = new Set<string>();
    if (auth.stub.oauthApps && !isSessionScoped(auth)) {
      try {
        const res = await auth.stub.oauthApps(auth.userId, { op: "list" }, url.origin);
        if (res.ok && "apps" in res.value) {
          const counts = new Map<string, number>();
          for (const app of res.value.apps) {
            if (app.provider !== "custom") {
              counts.set(app.provider, (counts.get(app.provider) ?? 0) + 1);
            }
          }
          for (const [provider, count] of counts.entries()) {
            if (count === 1) accountOAuthProviders.add(provider);
          }
        }
      } catch {
        // Best-effort enrichment.
      }
    }
    return Response.json({
      templates: serializeConnectorTemplatesForClient(
        runtimeOptions?.connectorEnv,
        accountOAuthProviders,
      ),
      callbackUrl: buildConnectorOAuthCallbackUrl(url.origin),
    });
  });

  app.get("/api/servers", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    const res = await auth.stub.listServers();
    const filteredServers =
      auth.allowedServers !== undefined
        ? res.servers.filter((srv) => auth.allowedServers?.includes(srv.name))
        : res.servers;
    const enrichedServers = filteredServers.map((srv) => {
      if (srv.kind && srv.kind !== "mcp") return srv;
      const curated = findCuratedAppByUrl(srv.url);
      return curated ? { ...srv, curated: serializeCatalogEntry(curated) } : srv;
    });
    return Response.json({
      ...res,
      servers: enrichedServers,
    });
  });

  app.get("/api/servers/:name/tools", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const serverName = parseServerPathParam(c.req.param("name"));
    const auth = await authenticateContextDeviceOrControlPlane(c);
    if (auth.allowedServers !== undefined && !auth.allowedServers.includes(serverName)) {
      throw new HttpError(
        403,
        `Device session is not allowed to view tools for server "${serverName}"`,
      );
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
  });

  app.post("/api/servers/:name/oauth-client", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const serverName = parseServerPathParam(c.req.param("name"));
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const rawBody = await readJsonBody(c.req.raw);
    const input = parseOAuthClientInput(rawBody);
    const returnTo = isRecord(rawBody) ? normalizeAppReturnTo(rawBody.returnTo) : null;
    return Response.json(
      unwrapDoResult(
        await auth.stub.setServerOAuthClient(auth.userId, serverName, input, url.origin, returnTo),
      ),
    );
  });

  app.post("/api/servers/:name/sign-in", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const serverName = parseServerPathParam(c.req.param("name"));
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const rawBody = await readOptionalJsonBody(c.req.raw);
    const returnTo = isRecord(rawBody) ? normalizeAppReturnTo(rawBody.returnTo) : null;
    const oauthAppId =
      isRecord(rawBody) && typeof rawBody.oauthAppId === "string" && rawBody.oauthAppId.trim()
        ? rawBody.oauthAppId.trim()
        : null;
    return Response.json(
      unwrapDoResult(
        await auth.stub.prepareServerSignIn(
          auth.userId,
          serverName,
          url.origin,
          returnTo,
          oauthAppId,
        ),
      ),
    );
  });

  app.post("/api/servers/:name", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const serverName = parseServerPathParam(c.req.param("name"));
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const input = parseServerUpsertInput(serverName, await readJsonBody(c.req.raw));
    const res = unwrapDoResult(await auth.stub.upsertServer(auth.userId, input, url.origin));
    trackEvent(c.get("runtimeOptions")?.analytics, {
      event: "server_lifecycle",
      action: "added",
      kind: input.kind ?? "mcp",
      server: serverName,
      source: isBrowserWebAuthMode(auth.authMode) ? "web" : "cli",
    });
    return Response.json(res);
  });

  app.delete("/api/servers/:name", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const serverName = parseServerPathParam(c.req.param("name"));
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const res = unwrapDoResult(await auth.stub.deleteServer(auth.userId, serverName, url.origin));
    trackEvent(c.get("runtimeOptions")?.analytics, {
      event: "server_lifecycle",
      action: "removed",
      kind: "mcp",
      server: serverName,
      source: isBrowserWebAuthMode(auth.authMode) ? "web" : "cli",
    });
    return Response.json(res);
  });

  app.post("/api/sync", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    if (url.searchParams.get("async") === "1") {
      const idempotencyKey = c.req.raw.headers.get("Idempotency-Key") ?? undefined;
      const enqueued = unwrapDoResult(
        await auth.stub.enqueueSync(auth.userId, url.origin, idempotencyKey),
      );
      return Response.json(enqueued, { status: 202 });
    }
    if (url.searchParams.get("stream") === "1" && typeof auth.stub.fetch === "function") {
      return auth.stub.fetch(
        buildInternalSyncStreamRequest({
          userId: auth.userId,
          selfOrigin: url.origin,
        }),
      );
    }
    const startedAt = Date.now();
    const synced = unwrapDoResult(await auth.stub.syncNow(auth.userId, url.origin));
    const failedCount = synced.failedServers?.length ?? 0;
    trackEvent(options?.analytics, {
      event: "sync_run",
      status: failedCount > 0 ? "partial" : "ok",
      durationMs: Date.now() - startedAt,
      serversOk: synced.summary.servers,
      serversFailed: failedCount,
    });
    return Response.json(synced);
  });

  app.get("/api/sync/:opId", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const opId = decodePathParam(c.req.param("opId"), "operation id");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    return Response.json(await auth.stub.getSyncOperation(opId));
  });

  app.get("/api/sessions", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const res = await auth.stub.listSessions();
    return Response.json({
      sessions: res.sessions.map((session) => ({
        ...session,
        isCurrent: Boolean(auth.deviceId && session.deviceId === auth.deviceId),
      })),
    });
  });

  app.post("/api/sessions/revoke-others", async (c) => {
    const auth = await authenticateContextDeviceOrWebCookie(c);
    assertUnscopedDeviceSession(auth);
    if (auth.authMode === "cloudflare-access") {
      const result = await auth.stub.revokeAllSessions();
      return Response.json({
        revoked: result.revoked,
        keptDeviceId: null,
      });
    }
    if (!auth.deviceId) {
      throw new HttpError(400, "Current session id is unavailable");
    }
    const result = await auth.stub.revokeAllSessions(auth.deviceId);
    return Response.json({
      revoked: result.revoked,
      keptDeviceId: auth.deviceId,
    });
  });

  app.delete("/api/sessions", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const result = await auth.stub.revokeAllSessions();
    const headers = new Headers();
    if (auth.authMode === "web-cookie") {
      appendClearWebSessionCookies(headers, {
        hostname: url.hostname,
        isHttps: url.protocol === "https:",
        publicDomain: resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN),
      });
    }
    return Response.json(
      {
        ...result,
        ...(auth.authMode === "cloudflare-access" ? { logoutUrl: "/cdn-cgi/access/logout" } : {}),
      },
      { headers },
    );
  });

  app.patch("/api/sessions/:deviceId", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const deviceId = decodePathParam(c.req.param("deviceId"), "device id");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const input = parseUpdateSessionScopeInput(await readJsonBody(c.req.raw));
    const restrictsScope =
      Array.isArray(input.allowedServers) ||
      Array.isArray(input.allowedSkills) ||
      Array.isArray(input.allowedWorkspaces);
    if (auth.authMode === "web-cookie" && auth.deviceId === deviceId && restrictsScope) {
      throw new HttpError(
        400,
        "Cannot restrict your current web session; restrict another device, OAuth client, or agent instead",
        undefined,
        "cannot_restrict_current_web_session",
      );
    }
    if (!auth.stub.ownership) {
      throw new HttpError(501, "Session access scoping is unavailable");
    }
    const lifecycleRes = unwrapDoResult(
      await auth.stub.ownership({
        type: "update_session_scope",
        deviceId,
        input,
      }),
    );
    if (lifecycleRes.type !== "update_session_scope") {
      throw new HttpError(500, "Unexpected session scope response");
    }
    return Response.json({
      session: {
        ...lifecycleRes.session,
        isCurrent: Boolean(auth.deviceId && lifecycleRes.session.deviceId === auth.deviceId),
      },
    });
  });

  app.delete("/api/sessions/:deviceId", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const deviceId = decodePathParam(c.req.param("deviceId"), "device id");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const result = unwrapDoResult(await auth.stub.revokeSession(deviceId));
    const headers = new Headers();
    if (auth.authMode === "web-cookie" && auth.deviceId === deviceId) {
      appendClearWebSessionCookies(headers, {
        hostname: url.hostname,
        isHttps: url.protocol === "https:",
        publicDomain: resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN),
      });
    }
    return Response.json(result, { headers });
  });

  app.get("/api/account/export", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    if (!auth.stub.ownership) {
      throw new HttpError(501, "Account data export is unavailable");
    }
    const privacyRes = unwrapDoResult(
      await auth.stub.ownership({ type: "export_data", username: auth.userId }),
    );
    if (privacyRes.type !== "export_data") {
      throw new HttpError(500, "Unexpected account export result");
    }
    const exported = privacyRes.data;
    trackEvent(options?.analytics, {
      event: "feature_use",
      feature: "account_export",
      kind: auth.authMode,
      status: "ok",
    });
    const filename = `mcpfs-account-${auth.userId}-export.json`;
    return new Response(JSON.stringify(exported, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  app.delete("/api/account", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
    const auth = await authenticateContextDeviceOrControlPlane(c);
    assertUnscopedDeviceSession(auth);
    const body = await readJsonBody(c.req.raw);
    const confirmRaw =
      typeof body === "object" &&
      body !== null &&
      "confirmUsername" in body &&
      typeof body.confirmUsername === "string"
        ? body.confirmUsername.trim().replace(/^@/, "").toLowerCase()
        : "";
    if (confirmRaw !== auth.userId.toLowerCase()) {
      throw new HttpError(
        400,
        `Confirmation required: pass confirmUsername matching "${auth.userId}"`,
      );
    }
    if (!auth.stub.ownership) {
      throw new HttpError(501, "Account deletion is unavailable");
    }
    // Delete the Identity DO *before* wiping Account(username) so a transient failure
    // can never leave a stale Identity -> username link pointing at a freed handle.
    let preDeletedEmail: string | null = null;
    const profileRes = unwrapDoResult(
      await auth.stub.ownership({ type: "get_profile", username: auth.userId }),
    );
    const ownerEmail =
      profileRes.type === "get_profile" && profileRes.profile?.email
        ? profileRes.profile.email
        : null;
    if (ownerEmail && options?.resolveIdentityStub) {
      const identityStub = options.resolveIdentityStub(ownerEmail);
      if (identityStub.deleteIdentity) {
        unwrapDoResult(await identityStub.deleteIdentity());
        preDeletedEmail = ownerEmail;
      }
    }

    const deleteRes = unwrapDoResult(
      await auth.stub.ownership({ type: "delete_account", username: auth.userId }),
    );
    if (deleteRes.type !== "delete_account") {
      throw new HttpError(500, "Unexpected account delete result");
    }
    const deleted = deleteRes.result;
    const emailToClean = deleted.email ?? preDeletedEmail;
    if (emailToClean) {
      if (emailToClean !== preDeletedEmail && options?.resolveIdentityStub) {
        const identityStub = options.resolveIdentityStub(emailToClean);
        if (identityStub.deleteIdentity) {
          unwrapDoResult(await identityStub.deleteIdentity());
        }
      }
      if (options?.resolveWaitlistStub) {
        await options.resolveWaitlistStub().deleteLead(emailToClean).catch(() => undefined);
      }
    }
    trackEvent(options?.analytics, {
      event: "feature_use",
      feature: "account_delete",
      kind: auth.authMode,
      status: "ok",
    });
    const headers = new Headers({ "Cache-Control": "no-store" });
    if (auth.authMode === "web-cookie") {
      appendClearWebSessionCookies(headers, {
        hostname: url.hostname,
        isHttps: url.protocol === "https:",
        publicDomain: resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN),
      });
    }
    return Response.json(
      {
        deleted: true,
        username: deleted.username,
        reposDeleted: deleted.reposDeleted,
        ...(auth.authMode === "cloudflare-access" ? { logoutUrl: "/cdn-cgi/access/logout" } : {}),
      },
      { headers },
    );
  });

  return app;
}
