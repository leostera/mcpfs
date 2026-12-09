import { Hono } from "hono";
import {
  claimUsernameSharded,
  startChallengeSharded,
  verifyChallengeSharded,
  type AccountOwnershipStub,
  type ShardedAuthDeps,
} from "../account/sharded-auth";
import {
  appendClearWebSessionCookies,
  appendWebSessionCookies,
  applyThemeCookieToHtml,
  assertCookieCsrf,
  extractSessionRequestMeta,
  parseWebHandoffToken,
  SESSION_COOKIE_NAME,
  THEME_COOKIE_NAME,
  WEB_SESSION_TTL_SECONDS,
} from "../account/web-auth";
import { isLoopbackHost } from "../auth";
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
} from "../email-auth";
import { findCuratedAppByUrl } from "../account/catalog/apps-catalog";
import { findConnectorTemplate } from "../connectors/templates";
import {
  buildConnectorOAuthFlowCookie,
  clearConnectorOAuthFlowCookie,
  CONNECTOR_OAUTH_COOKIE_NAME,
} from "../connectors/oauth";
import {
  buildOAuthFlowCookie,
  clearOAuthFlowCookie,
  OAUTH_FLOW_COOKIE_NAME,
  parseOAuthFlowToken,
  readCookieValue,
  renderOAuthResultHtml,
  unsealFlowState,
  verifyFlowCookieMatchesState,
  type OAuthResultServerLogo,
} from "../mcp-oauth";
import { isDeviceTokenFormat, resolveMasterKeyMaterial, sha256Hex } from "../secrets";
import { HttpError } from "../types";
import {
  assertSubdomainMatchesUser,
  assertUnscopedDeviceSession,
  authenticateDeviceOrControlPlane,
  DEFAULT_APP_PATH,
  normalizeAppReturnTo,
  readJsonBody,
  requireDirectoryStub,
  unwrapDoResult,
  type AccountStubResolver,
  type McpfsAppEnv,
  type WorkerRuntimeOptions,
} from "./context";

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

function resolveConnectedServerBranding(result: {
  readonly serverName: string;
  readonly serverUrl?: string;
  readonly templateId?: string;
}): { readonly displayName: string; readonly serverLogo: OAuthResultServerLogo } {
  const curated = result.serverUrl ? findCuratedAppByUrl(result.serverUrl) : null;
  if (curated) {
    return {
      displayName: curated.title,
      serverLogo: {
        label: curated.title,
        logoUrl: curated.logoUrl,
        color: curated.color,
        iconSvg: curated.iconSvg,
      },
    };
  }
  const tpl = result.templateId ? findConnectorTemplate(result.templateId) : null;
  if (tpl) {
    return {
      displayName: tpl.title,
      serverLogo: {
        label: tpl.title,
        color: tpl.color,
        iconSvg: tpl.iconSvg,
      },
    };
  }
  return {
    displayName: result.serverName,
    serverLogo: { label: result.serverName },
  };
}

function oauthHtmlResponse(
  status: number,
  setCookie: string,
  page: {
    readonly ok: boolean;
    readonly title: string;
    readonly message: string;
    readonly serverLogo?: OAuthResultServerLogo;
  },
  request?: Request,
): Response {
  const html = renderOAuthResultHtml(page);
  const themedHtml = request
    ? applyThemeCookieToHtml(html, readCookieValue(request.headers.get("Cookie"), THEME_COOKIE_NAME))
    : html;
  return new Response(themedHtml, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": setCookie,
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; img-src 'self' https://cdn.mcpfs.xyz; style-src 'unsafe-inline'",
    },
  });
}

async function redirectOrSetWebSession(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  username: string,
  returnTo?: string | null,
): Promise<Response> {
  const stub = resolveAccountStub(username);
  const tenant = extractTenantSubdomain(url.hostname);
  const safeReturnTo = normalizeAppReturnTo(returnTo) ?? DEFAULT_APP_PATH;
  const isOAuthReturn = safeReturnTo.startsWith("/oauth/authorize?");
  if (isOAuthReturn && tenant !== null && tenant !== username) {
    throw new HttpError(
      403,
      `Signed in as "@${username}", which does not match account subdomain "${tenant}"`,
    );
  }
  if (!isOAuthReturn && isPublicDomainHost(url.hostname) && tenant !== username) {
    const handoff = unwrapDoResult(
      await stub.webHandoff(username, {
        mode: "create",
        selfOrigin: url.origin,
        hostname: url.hostname,
      }),
    );
    if ("webLoginUrl" in handoff) {
      const target = new URL(handoff.webLoginUrl);
      if (safeReturnTo !== DEFAULT_APP_PATH) {
        target.searchParams.set("next", safeReturnTo);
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
  }

  const meta = extractSessionRequestMeta(request);
  const session = unwrapDoResult(
    await stub.login(username, "Web browser", WEB_SESSION_TTL_SECONDS, undefined, "web", meta),
  );
  const isHttps = url.protocol === "https:";
  const headers = new Headers({
    Location: safeReturnTo,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  appendWebSessionCookies(headers, {
    token: session.token,
    username,
    hostname: url.hostname,
    isHttps,
  });
  return new Response(null, { status: 302, headers });
}

async function finishWebAuthComplete(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  username: string,
  returnTo?: string | null,
): Promise<Response> {
  const stub = resolveAccountStub(username);
  const tenant = extractTenantSubdomain(url.hostname);
  const safeReturnTo = normalizeAppReturnTo(returnTo) ?? DEFAULT_APP_PATH;
  const isOAuthReturn = safeReturnTo.startsWith("/oauth/authorize?");
  if (isOAuthReturn && tenant !== null && tenant !== username) {
    throw new HttpError(
      403,
      `Signed in as "@${username}", which does not match account subdomain "${tenant}"`,
    );
  }
  if (!isOAuthReturn && isPublicDomainHost(url.hostname) && tenant !== username) {
    const handoff = unwrapDoResult(
      await stub.webHandoff(username, {
        mode: "create",
        selfOrigin: url.origin,
        hostname: url.hostname,
      }),
    );
    if ("webLoginUrl" in handoff) {
      const target = new URL(handoff.webLoginUrl);
      if (safeReturnTo !== DEFAULT_APP_PATH) {
        target.searchParams.set("next", safeReturnTo);
      }
      return Response.json({
        status: "authenticated",
        username,
        redirectUrl: target.toString(),
      });
    }
  }
  const meta = extractSessionRequestMeta(request);
  const session = unwrapDoResult(
    await stub.login(username, "Web browser", WEB_SESSION_TTL_SECONDS, undefined, "web", meta),
  );
  const isHttps = url.protocol === "https:";
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  appendWebSessionCookies(headers, {
    token: session.token,
    username,
    hostname: url.hostname,
    isHttps,
  });
  return Response.json(
    {
      status: "authenticated",
      username,
      redirectUrl: safeReturnTo,
    },
    { headers },
  );
}

function buildShardedAuthDeps(
  options: WorkerRuntimeOptions | undefined,
  resolveAccountStub: AccountStubResolver,
): ShardedAuthDeps | null {
  if (!options?.resolveIdentityStub) {
    return null;
  }
  const resolveIdentity = options.resolveIdentityStub;
  return {
    resolveIdentity,
    resolveAccount: (username: string): AccountOwnershipStub => {
      const stub = resolveAccountStub(username);
      return {
        claimOwnership: (rawEmail, createdAt) => {
          if (!stub.claimOwnership) {
            throw new HttpError(500, "Account stub does not support sharded ownership");
          }
          return stub.claimOwnership(rawEmail, createdAt);
        },
        releaseUnlinkedOwnership: (rawEmail) => {
          if (!stub.releaseUnlinkedOwnership) {
            throw new HttpError(500, "Account stub does not support sharded ownership");
          }
          return stub.releaseUnlinkedOwnership(rawEmail);
        },
        getOwnerProfile: (name) => {
          if (!stub.getOwnerProfile) {
            throw new HttpError(500, "Account stub does not support sharded ownership");
          }
          return stub.getOwnerProfile(name);
        },
      };
    },
    ...(options.resolveDirectoryStub
      ? { resolveLegacyDirectory: options.resolveDirectoryStub }
      : {}),
  };
}

export function createAuthRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.post("/api/auth/start", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
    const body = await readJsonBody(c.req.raw);
    const input = parseAuthStartInput(body);
    const sharded = buildShardedAuthDeps(options, resolveAccountStub);
    const challenge = sharded
      ? await startChallengeSharded(input.email, sharded)
      : unwrapDoResult(await requireDirectoryStub(options).createChallenge(input.email));

    const safeReturnTo = normalizeAppReturnTo(input.returnTo);
    const magicLink = input.callbackUrl
      ? buildMagicLinkUrl(url.origin, challenge.code, input.callbackUrl, input.state)
      : input.web
        ? buildWebMagicLinkUrl(url.origin, challenge.email, challenge.code, safeReturnTo)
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
  });

  app.get("/auth/click", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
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
      const sharded = buildShardedAuthDeps(options, resolveAccountStub);
      const verified = sharded
        ? await verifyChallengeSharded(email, code, sharded)
        : unwrapDoResult(await requireDirectoryStub(options).verifyChallenge(email, code));
      const safeReturnTo = normalizeAppReturnTo(url.searchParams.get("return_to"));
      if (verified.status === "needs_username") {
        const qs = new URLSearchParams({
          claim: verified.claimToken,
          suggested: verified.suggestedUsername,
        });
        if (safeReturnTo && safeReturnTo !== DEFAULT_APP_PATH) {
          qs.set("next", safeReturnTo);
        }
        return new Response(null, {
          status: 302,
          headers: {
            Location: `/auth/login?${qs.toString()}`,
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        });
      }
      return redirectOrSetWebSession(
        c.req.raw,
        url,
        resolveAccountStub,
        verified.username,
        safeReturnTo,
      );
    }

    const clickHtml = applyThemeCookieToHtml(
      renderAuthClickHtml(code),
      readCookieValue(c.req.raw.headers.get("Cookie"), THEME_COOKIE_NAME),
    );
    return new Response(clickHtml, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
      },
    });
  });

  app.get("/auth/session", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const rawToken = url.searchParams.get("t") ?? "";
    const parsed = parseWebHandoffToken(rawToken);
    if (!parsed) {
      throw new HttpError(401, "Web sign-in link is invalid, expired, or already used");
    }
    assertSubdomainMatchesUser(url.hostname, parsed.userId);
    const stub = resolveAccountStub(parsed.userId);
    const meta = extractSessionRequestMeta(c.req.raw);
    const redeemed = unwrapDoResult(
      await stub.webHandoff(parsed.userId, {
        mode: "redeem",
        handoffToken: parsed.fullToken,
        deviceName: "Web browser",
        meta,
      }),
    );
    if (!("token" in redeemed)) {
      throw new HttpError(500, "Unexpected web handoff redemption result");
    }
    const isHttps = url.protocol === "https:";
    const safeNext = normalizeAppReturnTo(url.searchParams.get("next")) ?? DEFAULT_APP_PATH;
    const headers = new Headers({
      Location: safeNext,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    appendWebSessionCookies(headers, {
      token: redeemed.token,
      username: parsed.userId,
      hostname: url.hostname,
      isHttps,
    });
    return new Response(null, { status: 302, headers });
  });

  app.post("/api/auth/web-handoff", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const auth = await authenticateDeviceOrControlPlane(
      c.req.raw,
      authEnv,
      url,
      resolveAccountStub,
    );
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
  });

  app.post("/api/auth/logout", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const isHttps = url.protocol === "https:";
    const cookieToken = readCookieValue(c.req.raw.headers.get("Cookie"), SESSION_COOKIE_NAME);
    if (cookieToken && isDeviceTokenFormat(cookieToken)) {
      assertCookieCsrf(c.req.raw, url);
    }
    try {
      const auth = await authenticateDeviceOrControlPlane(
        c.req.raw,
        authEnv,
        url,
        resolveAccountStub,
      );
      assertUnscopedDeviceSession(auth);
      if (auth.deviceId) {
        await auth.stub.revokeSession(auth.deviceId);
      }
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 401) {
        throw err;
      }
    }
    const headers = new Headers({ "Cache-Control": "private, no-store" });
    appendClearWebSessionCookies(headers, { hostname: url.hostname, isHttps });
    return Response.json({ ok: true }, { headers });
  });

  app.post("/api/auth/complete", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
    const body = await readJsonBody(c.req.raw);
    const input = parseAuthCompleteInput(body);
    const sharded = buildShardedAuthDeps(options, resolveAccountStub);
    const meta = extractSessionRequestMeta(c.req.raw);

    if (input.step === "verify_code") {
      const verified = sharded
        ? await verifyChallengeSharded(input.email, input.code, sharded)
        : unwrapDoResult(
            await requireDirectoryStub(options).verifyChallenge(input.email, input.code),
          );
      if (verified.status === "needs_username") {
        return Response.json({
          status: "needs_username",
          email: verified.email,
          claimToken: verified.claimToken,
          suggestedUsername: verified.suggestedUsername,
        });
      }

      if (input.web) {
        return finishWebAuthComplete(
          c.req.raw,
          url,
          resolveAccountStub,
          verified.username,
          input.returnTo,
        );
      }

      const stub = resolveAccountStub(verified.username);
      const session = unwrapDoResult(
        await stub.login(
          verified.username,
          input.deviceName,
          undefined,
          input.allowedServers,
          "cli",
          meta,
        ),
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

    const claimed = sharded
      ? await claimUsernameSharded(input.claimToken, input.username, sharded)
      : unwrapDoResult(
          await requireDirectoryStub(options).claimUsername(input.claimToken, input.username),
        );
    if (input.web) {
      return finishWebAuthComplete(
        c.req.raw,
        url,
        resolveAccountStub,
        claimed.username,
        input.returnTo,
      );
    }

    const stub = resolveAccountStub(claimed.username);
    const session = unwrapDoResult(
      await stub.login(
        claimed.username,
        input.deviceName,
        undefined,
        input.allowedServers,
        "cli",
        meta,
      ),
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
  });

  async function handleOAuthStartRequest(
    url: URL,
    resolveAccountStub: AccountStubResolver,
    buildCookie: (nonce: string, isHttps: boolean) => string,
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
        "Set-Cookie": buildCookie(opened.cookieNonce, isHttps),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  }

  async function handleOAuthCallbackRequest(params: {
    readonly request: Request;
    readonly url: URL;
    readonly masterKeyMaterial: string | undefined;
    readonly resolveAccountStub: AccountStubResolver;
    readonly cookieName: string;
    readonly clearCookie: string;
    readonly providerLabel: string;
  }): Promise<Response> {
    const { request, url, masterKeyMaterial, resolveAccountStub, cookieName, clearCookie, providerLabel } =
      params;
    const oauthError = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const rawState = url.searchParams.get("state") ?? "";

    if (!rawState || (!oauthError && !code)) {
      return oauthHtmlResponse(
        400,
        clearCookie,
        {
          ok: false,
          title: "Sign-in cancelled",
          message: oauthError
            ? `The ${providerLabel} declined sign-in (${oauthError}).`
            : "Missing OAuth authorization code or state.",
        },
        request,
      );
    }

    const masterKey = resolveMasterKeyMaterial(masterKeyMaterial, url.hostname);
    const state = await unsealFlowState(rawState, masterKey);
    if (!state) {
      return oauthHtmlResponse(
        400,
        clearCookie,
        {
          ok: false,
          title: "Sign-in expired",
          message: "This OAuth state is invalid or has expired. Start sign-in again.",
        },
        request,
      );
    }

    assertSubdomainMatchesUser(url.hostname, state.accountId);

    const cookieNonce = readCookieValue(request.headers.get("Cookie"), cookieName);
    const cookieValid = await verifyFlowCookieMatchesState(cookieNonce, state.nonceHash);
    if (!cookieValid || !cookieNonce) {
      return oauthHtmlResponse(
        403,
        clearCookie,
        {
          ok: false,
          title: "Sign-in blocked",
          message: "This sign-in callback did not match the browser session that started it.",
        },
        request,
      );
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
          ? normalizeAppReturnTo(result.extra.returnTo)
          : null;
      if (returnTo === DEFAULT_APP_PATH) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: `${DEFAULT_APP_PATH}?error=${encodeURIComponent(result.error)}`,
            "Set-Cookie": clearCookie,
            "Cache-Control": "no-store",
          },
        });
      }
      return oauthHtmlResponse(
        result.status,
        clearCookie,
        {
          ok: false,
          title: oauthError ? "Sign-in cancelled" : "Sign-in failed",
          message: result.error,
        },
        request,
      );
    }

    if (normalizeAppReturnTo(result.value.returnTo) === DEFAULT_APP_PATH) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: `${DEFAULT_APP_PATH}?connected=${encodeURIComponent(result.value.serverName)}`,
          "Set-Cookie": clearCookie,
          "Cache-Control": "no-store",
        },
      });
    }

    const { displayName, serverLogo } = resolveConnectedServerBranding(result.value);
    const toolsSummary =
      result.value.toolsCount !== undefined
        ? `${result.value.toolsCount} ${result.value.toolsCount === 1 ? "tool" : "tools"} ready across your devices and agents.`
        : "Ready across your devices and agents.";
    return oauthHtmlResponse(
      200,
      clearCookie,
      {
        ok: true,
        title: `${displayName} connected`,
        message: toolsSummary,
        serverLogo,
      },
      request,
    );
  }

  app.get("/auth/mcp/start", (c) =>
    handleOAuthStartRequest(c.get("reqUrl"), c.get("resolveAccountStub"), buildOAuthFlowCookie),
  );

  app.get("/auth/mcp/callback", (c) => {
    const url = c.get("reqUrl");
    return handleOAuthCallbackRequest({
      request: c.req.raw,
      url,
      masterKeyMaterial: c.get("authEnv").MCPFS_MASTER_KEY,
      resolveAccountStub: c.get("resolveAccountStub"),
      cookieName: OAUTH_FLOW_COOKIE_NAME,
      clearCookie: clearOAuthFlowCookie(url.protocol === "https:"),
      providerLabel: "MCP provider",
    });
  });

  app.get("/api/auth/connector/start", (c) =>
    handleOAuthStartRequest(
      c.get("reqUrl"),
      c.get("resolveAccountStub"),
      buildConnectorOAuthFlowCookie,
    ),
  );

  app.get("/api/auth/connector/callback", (c) => {
    const url = c.get("reqUrl");
    return handleOAuthCallbackRequest({
      request: c.req.raw,
      url,
      masterKeyMaterial: c.get("authEnv").MCPFS_MASTER_KEY,
      resolveAccountStub: c.get("resolveAccountStub"),
      cookieName: CONNECTOR_OAUTH_COOKIE_NAME,
      clearCookie: clearConnectorOAuthFlowCookie(url.protocol === "https:"),
      providerLabel: "OAuth provider",
    });
  });

  app.get("/api/auth/mcp/status", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const flowId = url.searchParams.get("flow")?.trim();
    if (!flowId) {
      throw new HttpError(400, "Missing flow query parameter");
    }
    const auth = await authenticateDeviceOrControlPlane(
      c.req.raw,
      authEnv,
      url,
      resolveAccountStub,
    );
    return Response.json(
      unwrapDoResult(await auth.stub.getOAuthFlowStatus(flowId, auth.allowedServers)),
    );
  });

  return app;
}
