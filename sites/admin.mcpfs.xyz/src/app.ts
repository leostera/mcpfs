import { Hono } from "hono";
import { z } from "zod";
import { parseTimeWindow } from "./analytics.ts";
import {
  buildAdminOtpEmail,
  buildSessionCookie,
  clearSessionCookie,
  constantTimeEqual,
  isValidCsrfMutation,
  normalizeEmail,
  parseAdminAllowlist,
  readCookie,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
} from "./auth.ts";
import { ADMIN_MCP_RESOURCES, handleAdminMcpRequest, listAdminMcpToolSummaries } from "./mcp.ts";
import type {
  AdminSessionInfo,
  AdminStub,
  AdminWorkerEnv,
  DoResult,
  WaitlistLeadStatus,
  WaitlistStats,
  WaitlistStub,
} from "./types.ts";

const DEFAULT_FROM_EMAIL = "login@mcpfs.xyz";
const ADMIN_DO_SINGLETON = "global";

const AuthRequestSchema = z.object({
  email: z.string().trim().min(3).max(254),
});

const AuthVerifySchema = z.object({
  email: z.string().trim().min(3).max(254),
  code: z.string().trim().min(6).max(12),
});

const AdmitEmailsSchema = z.object({
  emails: z.array(z.string().trim().email()).min(1).max(100),
});

const RunSqlSchema = z.object({
  sql: z.string().trim().min(1).max(4000),
});

const SaveQuerySchema = z.object({
  name: z.string().trim().min(1).max(80),
  sql: z.string().trim().min(1).max(4000),
});

const CreateTokenSchema = z.object({
  name: z.string().trim().min(1).max(80),
});

function getAdminStub(env: AdminWorkerEnv): AdminStub {
  return env.ADMIN.get(env.ADMIN.idFromName(ADMIN_DO_SINGLETON));
}

function isSecureRequest(req: Request): boolean {
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return true;
  }
}

function parseLeadStatus(raw: string | undefined): WaitlistLeadStatus | undefined {
  if (raw === "admitted" || raw === "waitlisted") {
    return raw;
  }
  return undefined;
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

async function resolveBearerAdminAuth(
  req: Request,
  env: AdminWorkerEnv,
  admin: AdminStub,
): Promise<AdminSessionInfo | null> {
  const bearer = extractBearerToken(req);
  if (!bearer) return null;
  const apiToken = env.ADMIN_API_TOKEN?.trim() ?? "";
  if (apiToken && constantTimeEqual(bearer, apiToken)) {
    return { email: "api-token", expiresAt: "" };
  }
  return admin.validateApiToken(bearer);
}

async function resolveAdminAuth(
  req: Request,
  env: AdminWorkerEnv,
  admin: AdminStub,
): Promise<AdminSessionInfo | null> {
  const bearerSession = await resolveBearerAdminAuth(req, env, admin);
  if (bearerSession) return bearerSession;

  const cookieToken = readCookie(req.headers.get("cookie"), SESSION_COOKIE_NAME);
  if (!cookieToken) return null;
  const session = await admin.validateSession(cookieToken);
  if (!session) return null;

  const allowlist = parseAdminAllowlist(env.ADMIN_EMAILS);
  if (allowlist.size > 0 && !allowlist.has(normalizeEmail(session.email))) {
    await admin.revokeSession(cookieToken);
    return null;
  }
  return session;
}

function applySecurityHeaders(headers: Headers): void {
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", "no-store");
  headers.set(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
}

async function parseBody<T>(req: Request, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const raw: unknown = await req.json();
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface CreateAdminAppOptions {
  readonly resolveWaitlist?: (env: AdminWorkerEnv) => WaitlistStub | null;
}

export function createAdminApp(
  options?: CreateAdminAppOptions,
): Hono<{ Bindings: AdminWorkerEnv }> {
  const app = new Hono<{ Bindings: AdminWorkerEnv }>();
  const resolveWaitlist = (env: AdminWorkerEnv): WaitlistStub | null =>
    options?.resolveWaitlist ? options.resolveWaitlist(env) : (env.WAITLIST_OVERRIDE ?? null);

  app.use("*", async (c, next) => {
    await next();
    applySecurityHeaders(c.res.headers);
  });

  app.get("/health", (c) => c.json({ ok: true, service: "mcpfs-admin" }));

  app.all("/mcp", async (c) => {
    const admin = getAdminStub(c.env);
    const session = await resolveBearerAdminAuth(c.req.raw, c.env, admin);
    if (!session) {
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Unauthorized: Bearer token required" },
        },
        401,
        { "WWW-Authenticate": 'Bearer realm="mcpfs-admin"' },
      );
    }
    return handleAdminMcpRequest({
      req: c.req.raw,
      admin,
      waitlist: resolveWaitlist(c.env),
    });
  });

  app.get("/api/me", async (c) => {
    const allowlist = parseAdminAllowlist(c.env.ADMIN_EMAILS);
    const admin = getAdminStub(c.env);
    const session = await resolveAdminAuth(c.req.raw, c.env, admin);
    if (!session) {
      return c.json({
        authenticated: false,
        configured: allowlist.size > 0,
      });
    }
    return c.json({
      authenticated: true,
      configured: true,
      email: session.email,
      expiresAt: session.expiresAt,
    });
  });

  app.post("/api/auth/request", async (c) => {
    if (!isValidCsrfMutation(c.req.raw)) {
      return c.json({ error: "Invalid request origin" }, 403);
    }
    const allowlist = parseAdminAllowlist(c.env.ADMIN_EMAILS);
    if (allowlist.size === 0) {
      return c.json({ error: "ADMIN_EMAILS is not configured" }, 503);
    }
    const body = await parseBody(c.req.raw, AuthRequestSchema);
    const email = body ? normalizeEmail(body.email) : "";
    if (!email.includes("@")) {
      return c.json({ error: "Valid email is required" }, 400);
    }
    if (!allowlist.has(email)) {
      return c.json({ ok: true });
    }
    if (!c.env.EMAIL) {
      return c.json({ error: "EMAIL binding is not configured" }, 503);
    }

    const admin = getAdminStub(c.env);
    const issued = await admin.issueOtp(email);
    if (!issued.ok) {
      return c.json({ error: issued.error }, issued.status === 429 ? 429 : 400);
    }

    const from = c.env.AUTH_FROM_EMAIL?.trim() || DEFAULT_FROM_EMAIL;
    await c.env.EMAIL.send(
      buildAdminOtpEmail({
        from,
        to: email,
        code: issued.value.code,
        expiresMinutes: issued.value.expiresMinutes,
      }),
    );
    return c.json({ ok: true });
  });

  app.post("/api/auth/verify", async (c) => {
    if (!isValidCsrfMutation(c.req.raw)) {
      return c.json({ error: "Invalid request origin" }, 403);
    }
    const allowlist = parseAdminAllowlist(c.env.ADMIN_EMAILS);
    if (allowlist.size === 0) {
      return c.json({ error: "ADMIN_EMAILS is not configured" }, 503);
    }
    const body = await parseBody(c.req.raw, AuthVerifySchema);
    if (!body) {
      return c.json({ error: "Invalid email or 6-digit code" }, 400);
    }
    const email = normalizeEmail(body.email);
    if (!allowlist.has(email)) {
      return c.json({ error: "Invalid or expired code" }, 401);
    }

    const admin = getAdminStub(c.env);
    const verified = await admin.verifyOtp(email, body.code);
    if (!verified.ok) {
      return c.json({ error: verified.error }, verified.status === 400 ? 400 : 401);
    }

    const secure = isSecureRequest(c.req.raw);
    c.header(
      "Set-Cookie",
      buildSessionCookie(verified.value.token, {
        secure,
        maxAgeSec: Math.floor(SESSION_TTL_MS / 1000),
      }),
    );
    return c.json({ ok: true, email: verified.value.email });
  });

  app.post("/api/auth/logout", async (c) => {
    if (!isValidCsrfMutation(c.req.raw)) {
      return c.json({ error: "Invalid request origin" }, 403);
    }
    const cookieToken = readCookie(c.req.raw.headers.get("cookie"), SESSION_COOKIE_NAME);
    if (cookieToken) {
      const admin = getAdminStub(c.env);
      await admin.revokeSession(cookieToken);
    }
    c.header("Set-Cookie", clearSessionCookie(isSecureRequest(c.req.raw)));
    return c.json({ ok: true });
  });

  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/me" || c.req.path.startsWith("/api/auth/")) {
      return next();
    }
    const method = c.req.method.toUpperCase();
    const isBearer = extractBearerToken(c.req.raw) !== null;
    if (method !== "GET" && method !== "HEAD" && !isBearer && !isValidCsrfMutation(c.req.raw)) {
      return c.json({ error: "Invalid request origin" }, 403);
    }
    const admin = getAdminStub(c.env);
    const session = await resolveAdminAuth(c.req.raw, c.env, admin);
    if (!session) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return next();
  });

  app.get("/api/overview", async (c) => {
    const window = parseTimeWindow(c.req.query("window"));
    const forceRefresh = c.req.query("refresh") === "1";
    const admin = getAdminStub(c.env);
    const waitlist = resolveWaitlist(c.env);
    const missingWaitlist: DoResult<WaitlistStats> = {
      ok: false,
      status: 503,
      error: "KeystoneDB Waitlist is not bound",
    };

    const [analytics, waitlistRes] = await Promise.all([
      admin.getDashboard(window, { forceRefresh }),
      waitlist ? waitlist.getStats() : Promise.resolve(missingWaitlist),
    ]);
    return c.json({
      analytics,
      waitlist: waitlistRes.ok ? waitlistRes.value : null,
      waitlistError: waitlistRes.ok ? null : waitlistRes.error,
    });
  });

  app.get("/api/leads", async (c) => {
    const status = parseLeadStatus(c.req.query("status"));
    const rawLimit = Number(c.req.query("limit") ?? 100);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(500, Math.floor(rawLimit)))
      : 100;
    const waitlist = resolveWaitlist(c.env);
    if (!waitlist) {
      return c.json({ error: "KeystoneDB Waitlist is not bound" }, 503);
    }
    const res = await waitlist.listLeads({ ...(status ? { status } : {}), limit });
    if (!res.ok) {
      return c.json({ error: res.error }, 500);
    }
    return c.json({ leads: res.value });
  });

  app.post("/api/leads/admit", async (c) => {
    const body = await parseBody(c.req.raw, AdmitEmailsSchema);
    if (!body) {
      return c.json({ error: "Provide a non-empty emails array" }, 400);
    }
    const waitlist = resolveWaitlist(c.env);
    if (!waitlist) {
      return c.json({ error: "KeystoneDB Waitlist is not bound" }, 503);
    }
    const res = await waitlist.admitEmails(body.emails);
    if (!res.ok) {
      return c.json({ error: res.error }, 400);
    }
    return c.json(res.value);
  });

  app.delete("/api/leads/:email", async (c) => {
    const email = decodeURIComponent(c.req.param("email"));
    const waitlist = resolveWaitlist(c.env);
    if (!waitlist) {
      return c.json({ error: "KeystoneDB Waitlist is not bound" }, 503);
    }
    const res = await waitlist.deleteLead(email);
    if (!res.ok) {
      return c.json({ error: res.error }, 400);
    }
    return c.json(res.value);
  });

  app.post("/api/sql", async (c) => {
    const body = await parseBody(c.req.raw, RunSqlSchema);
    if (!body) {
      return c.json({ error: "SQL query is required" }, 400);
    }
    const admin = getAdminStub(c.env);
    const res = await admin.runSql(body.sql);
    if (!res.ok) {
      return c.json({ error: res.error }, res.status === 503 ? 503 : 400);
    }
    return c.json(res.value);
  });

  app.get("/api/queries", async (c) => {
    const admin = getAdminStub(c.env);
    const queries = await admin.listSavedQueries();
    return c.json({ queries });
  });

  app.post("/api/queries", async (c) => {
    const body = await parseBody(c.req.raw, SaveQuerySchema);
    if (!body) {
      return c.json({ error: "Query name and SQL are required" }, 400);
    }
    const admin = getAdminStub(c.env);
    const res = await admin.saveQuery(body.name, body.sql);
    if (!res.ok) {
      return c.json({ error: res.error }, 400);
    }
    return c.json({ query: res.value }, 201);
  });

  app.delete("/api/queries/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const admin = getAdminStub(c.env);
    const res = await admin.deleteSavedQuery(id);
    if (!res.ok) {
      return c.json({ error: res.error }, 400);
    }
    return c.json(res.value);
  });

  app.get("/api/mcp/info", (c) => {
    const origin = new URL(c.req.url).origin;
    return c.json({
      endpoint: `${origin}/mcp`,
      tools: listAdminMcpToolSummaries(),
      resources: ADMIN_MCP_RESOURCES,
    });
  });

  app.get("/api/tokens", async (c) => {
    const admin = getAdminStub(c.env);
    const tokens = await admin.listApiTokens();
    return c.json({ tokens });
  });

  app.post("/api/tokens", async (c) => {
    const body = await parseBody(c.req.raw, CreateTokenSchema);
    if (!body) {
      return c.json({ error: "Token name is required" }, 400);
    }
    const admin = getAdminStub(c.env);
    const session = await resolveAdminAuth(c.req.raw, c.env, admin);
    const createdBy = session?.email ?? "admin";
    const res = await admin.createApiToken(body.name, createdBy);
    if (!res.ok) {
      return c.json({ error: res.error }, 400);
    }
    return c.json(res.value, 201);
  });

  app.delete("/api/tokens/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const admin = getAdminStub(c.env);
    const res = await admin.revokeApiToken(id);
    if (!res.ok) {
      return c.json({ error: res.error }, 400);
    }
    return c.json(res.value);
  });

  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  app.all("*", async (c) => {
    if (c.env.ASSETS) {
      const assetRes = await c.env.ASSETS.fetch(c.req.raw);
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers: new Headers(assetRes.headers),
      });
    }
    return c.json({ error: "Not found" }, 404);
  });

  return app;
}
