import { Hono } from "hono";
import type { DoResult } from "../account/repos.js";
import type { CompletedOAuthFlowResult } from "../account/store.js";
import {
  claimUsernameSharded,
  resolveAccountProfileSharded,
  startChallengeSharded,
  verifyChallengeSharded,
  type AccountOwnershipStub,
  type ShardedAuthDeps,
} from "../account/identity/sharded-auth.js";
import {
  resolveSignupPolicyLimits,
  type WaitlistLeadStatus,
} from "../account/identity/waitlist.js";
import { trackEvent } from "../account/identity/analytics.js";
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
} from "../account/web-auth.js";
import { authenticateControlPlane, hasCloudflareAccessConfig, isLoopbackHost } from "../auth.js";
import {
  buildMagicLinkUrl,
  buildSignInEmail,
  buildWaitlistEmail,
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
  parseUsername,
  renderAuthClickHtml,
  resolveAccountUrl,
  resolvePublicDomain,
  type AuthEmailMessage,
  type EmailSender,
} from "../email-auth.js";
import { findCuratedAppByUrl } from "../account/catalog/apps-catalog.js";
import { tryResolveOAuthAppBatchCallbackRedirect } from "../account/oauth-app-connect.js";
import { findConnectorTemplate } from "../connectors/templates.js";
import {
  buildConnectorOAuthFlowCookie,
  clearConnectorOAuthFlowCookie,
  CONNECTOR_OAUTH_COOKIE_NAME,
} from "../connectors/oauth.js";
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
} from "../mcp-oauth.js";
import { isDeviceTokenFormat, resolveMasterKeyMaterial, sha256Hex } from "../secrets.js";
import { HttpError, normalizeServerReturnTo } from "../types.js";
import {
  assertSubdomainMatchesUser,
  assertUnscopedDeviceSession,
  authenticateContextDeviceOrControlPlane,
  DEFAULT_APP_PATH,
  normalizeAppReturnTo,
  readJsonBody,
  requireDirectoryStub,
  unwrapDoResult,
  type AccountStubResolver,
  type McpfsAppEnv,
  type WorkerRuntimeOptions,
} from "./context.js";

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
    const detail = err instanceof Error ? err.message : String(err);
    if (!isLoopback) {
      console.error(`[mcpfs auth] sign-in email delivery failed (${detail})`);
      throw new HttpError(502, "Failed to deliver sign-in email");
    }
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
      },
    };
  }
  const tpl = result.templateId ? findConnectorTemplate(result.templateId) : null;
  if (tpl) {
    return {
      displayName: tpl.title,
      serverLogo: {
        label: tpl.title,
        logoUrl: tpl.logoUrl,
        color: tpl.color,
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
  setCookie: string | null,
  page: {
    readonly ok: boolean;
    readonly title: string;
    readonly message: string;
    readonly serverLogo?: OAuthResultServerLogo;
  },
  request?: Request,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const html = renderOAuthResultHtml(page);
  const themedHtml = request
    ? applyThemeCookieToHtml(html, readCookieValue(request.headers.get("Cookie"), THEME_COOKIE_NAME))
    : html;
  return new Response(themedHtml, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...(setCookie !== null ? { "Set-Cookie": setCookie } : {}),
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; img-src 'self' https://cdn.mcpfs.xyz; style-src 'unsafe-inline'",
      ...extraHeaders,
    },
  });
}

async function redirectOrSetWebSession(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  username: string,
  returnTo?: string | null,
  publicDomain?: string,
): Promise<Response> {
  const resolvedPublicDomain = resolvePublicDomain(publicDomain);
  const stub = resolveAccountStub(username);
  const tenant = extractTenantSubdomain(url.hostname, resolvedPublicDomain);
  const safeReturnTo = normalizeAppReturnTo(returnTo) ?? DEFAULT_APP_PATH;
  const isOAuthReturn = safeReturnTo.startsWith("/oauth/authorize?");
  if (isOAuthReturn && tenant !== null && tenant !== username) {
    throw new HttpError(
      403,
      `Signed in as "@${username}", which does not match account subdomain "${tenant}"`,
    );
  }
  if (!isOAuthReturn && isPublicDomainHost(url.hostname, resolvedPublicDomain) && tenant !== username) {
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
    publicDomain: resolvedPublicDomain,
  });
  return new Response(null, { status: 302, headers });
}

async function finishWebAuthComplete(
  request: Request,
  url: URL,
  resolveAccountStub: AccountStubResolver,
  username: string,
  returnTo?: string | null,
  publicDomain?: string,
): Promise<Response> {
  const resolvedPublicDomain = resolvePublicDomain(publicDomain);
  const stub = resolveAccountStub(username);
  const tenant = extractTenantSubdomain(url.hostname, resolvedPublicDomain);
  const safeReturnTo = normalizeAppReturnTo(returnTo) ?? DEFAULT_APP_PATH;
  const isOAuthReturn = safeReturnTo.startsWith("/oauth/authorize?");
  if (isOAuthReturn && tenant !== null && tenant !== username) {
    throw new HttpError(
      403,
      `Signed in as "@${username}", which does not match account subdomain "${tenant}"`,
    );
  }
  if (!isOAuthReturn && isPublicDomainHost(url.hostname, resolvedPublicDomain) && tenant !== username) {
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
    publicDomain: resolvedPublicDomain,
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
        ownership: (action) => {
          if (!stub.ownership) {
            throw new HttpError(500, "Account stub does not support sharded ownership");
          }
          return stub.ownership(action);
        },
      };
    },
  };
}

function resolveUsernameCheckCorsOrigin(request: Request, url: URL): string | null {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  if (origin === url.origin) return origin;
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    if (
      (parsed.protocol === "https:" &&
        (host === "mcpfs.leostera.dev" || host === "mcpfs.xyz" || host.endsWith(".mcpfs.xyz"))) ||
      isLoopbackHost(host)
    ) {
      return origin;
    }
  } catch {
    return null;
  }
  return null;
}

function buildUsernameCheckHeaders(request: Request, url: URL): Headers {
  const headers = new Headers({ "Cache-Control": "no-store" });
  const allowed = resolveUsernameCheckCorsOrigin(request, url);
  if (allowed) {
    headers.set("Access-Control-Allow-Origin", allowed);
    headers.set("Access-Control-Allow-Methods", "GET, OPTIONS");
    headers.set("Vary", "Origin");
  }
  return headers;
}

async function assertControlPlaneAdmin(
  request: Request,
  authEnv: McpfsAppEnv["Variables"]["authEnv"],
  url: URL,
): Promise<void> {
  await authenticateControlPlane(request, authEnv, url);
}

export function createAuthRoutes(): Hono<McpfsAppEnv> {
  const app = new Hono<McpfsAppEnv>();

  app.options("/api/usernames/check", (c) => {
    const url = c.get("reqUrl");
    return new Response(null, { status: 204, headers: buildUsernameCheckHeaders(c.req.raw, url) });
  });

  app.get("/api/usernames/check", async (c) => {
    const url = c.get("reqUrl");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
    const headers = buildUsernameCheckHeaders(c.req.raw, url);
    const raw = (url.searchParams.get("username") ?? "").trim().toLowerCase();
    let normalized: string;
    try {
      normalized = parseUsername(raw);
    } catch (err) {
      trackEvent(options?.analytics, { event: "username_check", outcome: "invalid" });
      return Response.json(
        {
          available: false,
          reason: err instanceof HttpError ? err.message : "Invalid username",
        },
        { headers },
      );
    }

    const accountStub = resolveAccountStub(normalized);
    let taken = false;
    if (accountStub.ownership) {
      const profile = await resolveAccountProfileSharded(normalized, {
        ownership: (action) => {
          if (!accountStub.ownership) {
            throw new HttpError(500, "Account stub does not support sharded ownership");
          }
          return accountStub.ownership(action);
        },
      });
      taken = profile !== null;
    }

    trackEvent(options?.analytics, {
      event: "username_check",
      outcome: taken ? "taken" : "available",
    });
    return Response.json(
      {
        available: !taken,
        normalized,
        ...(taken ? { reason: `Username "${normalized}" is already taken` } : {}),
      },
      { headers },
    );
  });

  app.get("/api/admin/signups", async (c) => {
    const authEnv = c.get("authEnv");
    const url = c.get("reqUrl");
    const options = c.get("runtimeOptions");
    await assertControlPlaneAdmin(c.req.raw, authEnv, url);
    if (!options?.resolveWaitlistStub) {
      throw new HttpError(503, "Waitlist is not configured");
    }
    const waitlist = options.resolveWaitlistStub();
    const rawStatus = url.searchParams.get("status");
    const status: WaitlistLeadStatus | undefined =
      rawStatus === "admitted" || rawStatus === "waitlisted" ? rawStatus : undefined;
    const rawLimit = url.searchParams.get("limit");
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isInteger(parsedLimit) && parsedLimit > 0
        ? parsedLimit
        : undefined;
    const [stats, leads, limits] = await Promise.all([
      waitlist.getStats().then(unwrapDoResult),
      waitlist
        .listLeads({
          ...(status ? { status } : {}),
          ...(limit ? { limit } : {}),
        })
        .then(unwrapDoResult),
      resolveSignupPolicyLimits(options.flags),
    ]);
    return Response.json({ stats, limits, leads }, { headers: { "Cache-Control": "no-store" } });
  });

  app.post("/api/admin/signups/admit", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const options = c.get("runtimeOptions");
    await assertControlPlaneAdmin(c.req.raw, authEnv, url);
    if (!options?.resolveWaitlistStub) {
      throw new HttpError(503, "Waitlist is not configured");
    }
    const body = await readJsonBody(c.req.raw);
    const rawEmails =
      typeof body === "object" && body !== null && "emails" in body && Array.isArray(body.emails)
        ? body.emails.filter((entry): entry is string => typeof entry === "string")
        : null;
    if (!rawEmails || rawEmails.length === 0 || rawEmails.length > 500) {
      throw new HttpError(400, "Field 'emails' must be a non-empty array of up to 500 emails");
    }
    const result = unwrapDoResult(await options.resolveWaitlistStub().admitEmails(rawEmails));
    return Response.json({ ok: true, admitted: result.admitted });
  });

  app.delete("/api/admin/signups/:email", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const options = c.get("runtimeOptions");
    await assertControlPlaneAdmin(c.req.raw, authEnv, url);
    if (!options?.resolveWaitlistStub) {
      throw new HttpError(503, "Waitlist is not configured");
    }
    const rawEmail = decodeURIComponent(c.req.param("email") ?? "");
    const email = parseNormalizedEmail(rawEmail);
    const result = unwrapDoResult(await options.resolveWaitlistStub().deleteLead(email));
    return Response.json({ ok: true, deleted: result.deleted });
  });

  const assertEmailOtpEnabled = (
    authEnv: McpfsAppEnv["Variables"]["authEnv"],
    options: WorkerRuntimeOptions | undefined,
    url: URL,
  ): void => {
    if (hasCloudflareAccessConfig(authEnv) && !options?.emailSender && !isLoopbackHost(url.hostname)) {
      throw new HttpError(
        403,
        "This instance uses Cloudflare Access sign-in; email sign-up is disabled",
      );
    }
  };

  app.post("/api/auth/start", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
    assertEmailOtpEnabled(authEnv, options, url);
    const body = await readJsonBody(c.req.raw);
    const input = parseAuthStartInput(body);
    const sharded = buildShardedAuthDeps(options, resolveAccountStub);
    const source: "cli" | "web" = input.web ? "web" : "cli";
    const fromAddr = authEnv.MCPFS_EMAIL_FROM?.trim() || DEFAULT_EMAIL_FROM;
    const isLoopback = isLoopbackHost(url.hostname);

    let isReturningUser = false;
    if (sharded) {
      const existingUsername = await sharded.resolveIdentity(input.email).getLinkedUsername();
      if (existingUsername !== null) {
        const profile = await resolveAccountProfileSharded(
          existingUsername,
          sharded.resolveAccount(existingUsername),
        );
        isReturningUser = profile?.email === input.email;
      }
    }

    let effectiveDesiredUsername = input.username;
    if (!isReturningUser && options?.resolveWaitlistStub) {
      const limits = await resolveSignupPolicyLimits(options.flags);
      const gateResult = unwrapDoResult(
        await options.resolveWaitlistStub().evaluateSignup({
          email: input.email,
          ...(input.username ? { desiredUsername: input.username } : {}),
          source,
          limits,
        }),
      );
      if (!gateResult.admitted) {
        trackEvent(options.analytics, {
          event: "signup_attempt",
          source,
          outcome: "waitlisted",
        });
        if (gateResult.sendWaitlistEmail) {
          const waitlistMsg = buildWaitlistEmail({
            to: input.email,
            from: fromAddr,
            ...(gateResult.desiredUsername ? { desiredUsername: gateResult.desiredUsername } : {}),
          });
          await deliverAuthEmail(waitlistMsg, options.emailSender, isLoopback);
        }
        return Response.json(
          {
            ok: false,
            waitlisted: true,
            code: "signup_waitlisted",
            reason: gateResult.reason,
            error:
              "Signups are currently closed. We saved your spot and will email you when new spots open up.",
            ...(gateResult.desiredUsername
              ? { desiredUsername: gateResult.desiredUsername }
              : {}),
          },
          { status: 429, headers: { "Cache-Control": "no-store" } },
        );
      }
      effectiveDesiredUsername = gateResult.desiredUsername ?? effectiveDesiredUsername;
      trackEvent(options.analytics, {
        event: "signup_attempt",
        source,
        outcome: "admitted",
      });
    } else {
      trackEvent(options?.analytics, {
        event: "signup_attempt",
        source,
        outcome: isReturningUser ? "returning" : "admitted",
      });
    }

    const challenge = sharded
      ? await startChallengeSharded(input.email, sharded)
      : unwrapDoResult(await requireDirectoryStub(options).createChallenge(input.email));

    const safeReturnTo = normalizeAppReturnTo(input.returnTo);
    const magicLink = input.callbackUrl
      ? buildMagicLinkUrl(url.origin, challenge.code, input.callbackUrl, input.state)
      : input.web
        ? buildWebMagicLinkUrl(
            url.origin,
            challenge.email,
            challenge.code,
            safeReturnTo,
            effectiveDesiredUsername,
          )
        : undefined;
    const message = buildSignInEmail({
      to: challenge.email,
      from: fromAddr,
      code: challenge.code,
      ...(magicLink ? { magicLink } : {}),
    });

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
    const authEnv = c.get("authEnv");
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
    assertEmailOtpEnabled(authEnv, options, url);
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
        const rawDesired = url.searchParams.get("username")?.trim().toLowerCase() ?? "";
        if (rawDesired.length > 0) {
          try {
            const desired = parseUsername(rawDesired);
            const claimed = sharded
              ? await claimUsernameSharded(verified.claimToken, desired, sharded)
              : unwrapDoResult(
                  await requireDirectoryStub(options).claimUsername(verified.claimToken, desired),
                );
            trackEvent(options?.analytics, { event: "account_created", source: "web" });
            return redirectOrSetWebSession(
              c.req.raw,
              url,
              resolveAccountStub,
              claimed.username,
              safeReturnTo,
              c.get("authEnv").MCPFS_PUBLIC_DOMAIN,
            );
          } catch {
            // Desired username was taken or invalid; fall back cleanly to inline username picker.
          }
        }
        const qs = new URLSearchParams({
          claim: verified.claimToken,
          suggested: rawDesired || verified.suggestedUsername,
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
        c.get("authEnv").MCPFS_PUBLIC_DOMAIN,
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
    const authEnv = c.get("authEnv");
    const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);
    appendWebSessionCookies(headers, {
      token: redeemed.token,
      username: parsed.userId,
      hostname: url.hostname,
      isHttps,
      publicDomain,
    });
    return new Response(null, { status: 302, headers });
  });

  app.post("/api/auth/web-handoff", async (c) => {
    const url = c.get("reqUrl");
    const auth = await authenticateContextDeviceOrControlPlane(c);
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
    const isHttps = url.protocol === "https:";
    const cookieToken = readCookieValue(c.req.raw.headers.get("Cookie"), SESSION_COOKIE_NAME);
    if (cookieToken && isDeviceTokenFormat(cookieToken)) {
      assertCookieCsrf(c.req.raw, url);
    }
    let wasCloudflareAccess = false;
    try {
      const auth = await authenticateContextDeviceOrControlPlane(c);
      assertUnscopedDeviceSession(auth);
      wasCloudflareAccess = auth.authMode === "cloudflare-access";
      if (auth.deviceId) {
        await auth.stub.revokeSession(auth.deviceId);
      }
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 401) {
        throw err;
      }
    }
    const headers = new Headers({ "Cache-Control": "private, no-store" });
    appendClearWebSessionCookies(headers, {
      hostname: url.hostname,
      isHttps,
      publicDomain: resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN),
    });
    return Response.json(
      {
        ok: true,
        ...(wasCloudflareAccess ? { logoutUrl: "/cdn-cgi/access/logout" } : {}),
      },
      { headers },
    );
  });

  app.post("/api/auth/complete", async (c) => {
    const url = c.get("reqUrl");
    const authEnv = c.get("authEnv");
    const publicDomain = resolvePublicDomain(authEnv.MCPFS_PUBLIC_DOMAIN);
    const resolveAccountStub = c.get("resolveAccountStub");
    const options = c.get("runtimeOptions");
    assertEmailOtpEnabled(authEnv, options, url);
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
          publicDomain,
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
        accountUrl: resolveAccountUrl(url, verified.username, publicDomain),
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
    trackEvent(options?.analytics, {
      event: "account_created",
      source: input.web ? "web" : "cli",
    });
    if (input.web) {
      return finishWebAuthComplete(
        c.req.raw,
        url,
        resolveAccountStub,
        claimed.username,
        input.returnTo,
        publicDomain,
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
      accountUrl: resolveAccountUrl(url, claimed.username, publicDomain),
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

  function renderOAuthCallbackOutcome(
    result: DoResult<CompletedOAuthFlowResult>,
    params: {
      readonly request: Request;
      readonly clearCookie: string;
      readonly oauthError: string | null;
    },
  ): Response {
    const { request, clearCookie, oauthError } = params;
    if (!result.ok) {
      if (result.errorCode === "oauth_in_progress") {
        // Keep the flow cookie intact and render a retryable 503 HTML page instead of
        // redirecting to an error query or showing a misleading "already completed" failure.
        return oauthHtmlResponse(
          result.status,
          null,
          {
            ok: false,
            title: "Sign-in still completing",
            message: result.error,
          },
          request,
          { "Retry-After": "2" },
        );
      }
      const returnTo =
        result.extra && typeof result.extra.returnTo === "string"
          ? normalizeServerReturnTo(normalizeAppReturnTo(result.extra.returnTo))
          : undefined;
      if (returnTo) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: `${returnTo}?error=${encodeURIComponent(result.error)}`,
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
          title: oauthError || result.errorCode === "oauth_declined" ? "Sign-in cancelled" : "Sign-in failed",
          message: result.error,
        },
        request,
      );
    }

    const returnTo = normalizeServerReturnTo(normalizeAppReturnTo(result.value.returnTo));
    if (returnTo) {
      const targetQuery = result.value.syncError
        ? `error=${encodeURIComponent(result.value.syncError)}`
        : `connected=${encodeURIComponent(result.value.serverName)}`;
      return new Response(null, {
        status: 302,
        headers: {
          Location: `${returnTo}?${targetQuery}`,
          "Set-Cookie": clearCookie,
          "Cache-Control": "no-store",
        },
      });
    }

    const { displayName, serverLogo } = resolveConnectedServerBranding(result.value);
    if (result.value.syncError) {
      return oauthHtmlResponse(
        200,
        clearCookie,
        {
          ok: false,
          title: `${displayName} needs attention`,
          message: result.value.syncError,
          serverLogo,
        },
        request,
      );
    }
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

    const stub = resolveAccountStub(state.accountId);
    const cookieNonce = readCookieValue(request.headers.get("Cookie"), cookieName);
    const cookieValid = await verifyFlowCookieMatchesState(cookieNonce, state.nonceHash);
    if (!cookieValid || !cookieNonce) {
      // Missing cookie replay: the first callback response clears the flow cookie with
      // `Set-Cookie: Max-Age=0`, so a subsequent browser reload / back-navigation arrives
      // with no flow cookie. Only when the cookie is absent (never on a wrong non-empty
      // cookie), perform a strictly read-only lookup for an already-redeemed outcome bound
      // to this exact sealed `flowHash` + `nonceHash` on this account's subdomain. Unredeemed
      // flows (login CSRF) always return `null` and fall through to 403 without mutating state.
      if (!cookieNonce && typeof stub.getCompletedOAuthFlowOutcome === "function") {
        const replayed = await stub.getCompletedOAuthFlowOutcome({
          flowHash: state.flowHash,
          expectedNonceHash: state.nonceHash,
        });
        if (replayed.ok && replayed.value !== null) {
          const replayOutcome = replayed.value;
          const replayInProgress =
            !replayOutcome.ok && replayOutcome.errorCode === "oauth_in_progress";
          const batchRedirect = replayInProgress
            ? null
            : await tryResolveOAuthAppBatchCallbackRedirect({
                stub,
                accountId: state.accountId,
                flowHash: state.flowHash,
                returnTo: replayOutcome.ok
                  ? (replayOutcome.value.returnTo ?? null)
                  : replayOutcome.extra && typeof replayOutcome.extra.returnTo === "string"
                    ? replayOutcome.extra.returnTo
                    : null,
                selfOrigin: url.origin,
                outcome: replayOutcome.ok
                  ? replayOutcome.value.syncError
                    ? { ok: false, error: replayOutcome.value.syncError, declined: false }
                    : { ok: true, serverName: replayOutcome.value.serverName }
                  : {
                      ok: false,
                      error: replayOutcome.error,
                      declined: Boolean(oauthError || replayOutcome.errorCode === "oauth_declined"),
                    },
                readOnly: true,
              });
          if (batchRedirect) {
            return new Response(null, {
              status: 302,
              headers: {
                Location: batchRedirect,
                "Set-Cookie": clearCookie,
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
              },
            });
          }
          return renderOAuthCallbackOutcome(replayOutcome, { request, clearCookie, oauthError });
        }
      }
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

    const cookieNonceHash = await sha256Hex(cookieNonce);
    const result = await stub.completeOAuthFlow(state.accountId, {
      flowHash: state.flowHash,
      cookieNonceHash,
      code: code ?? "",
      selfOrigin: url.origin,
      ...(oauthError ? { oauthError } : {}),
    });
    const isRetryableInProgress = !result.ok && result.errorCode === "oauth_in_progress";
    const batchRedirect = isRetryableInProgress
      ? null
      : await tryResolveOAuthAppBatchCallbackRedirect({
          stub,
          accountId: state.accountId,
          flowHash: state.flowHash,
          returnTo: result.ok
            ? (result.value.returnTo ?? null)
            : result.extra && typeof result.extra.returnTo === "string"
              ? result.extra.returnTo
              : null,
          selfOrigin: url.origin,
          outcome: result.ok
            ? result.value.syncError
              ? { ok: false, error: result.value.syncError, declined: false }
              : { ok: true, serverName: result.value.serverName }
            : {
                ok: false,
                error: result.error,
                declined: Boolean(oauthError || result.errorCode === "oauth_declined"),
              },
        });
    if (batchRedirect) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: batchRedirect,
          "Set-Cookie": clearCookie,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      });
    }
    return renderOAuthCallbackOutcome(result, { request, clearCookie, oauthError });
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
    const flowId = url.searchParams.get("flow")?.trim();
    if (!flowId) {
      throw new HttpError(400, "Missing flow query parameter");
    }
    const auth = await authenticateContextDeviceOrControlPlane(c);
    return Response.json(
      unwrapDoResult(await auth.stub.getOAuthFlowStatus(flowId, auth.allowedServers)),
    );
  });

  return app;
}
