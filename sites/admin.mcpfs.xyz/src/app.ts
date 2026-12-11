import { Hono } from "hono";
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
import type {
  AdminSessionInfo,
  AdminStub,
  AdminWorkerEnv,
  SignupGateStub,
  SignupLeadStatus,
} from "./types.ts";
import { renderDashboardPage, renderLoginPage } from "./ui.ts";

const DEFAULT_FROM_EMAIL = "login@mcpfs.xyz";
const ADMIN_DO_SINGLETON = "global";
const SIGNUP_GATE_SINGLETON = "global";

function getAdminStub(env: AdminWorkerEnv): AdminStub {
  return env.ADMIN.get(env.ADMIN.idFromName(ADMIN_DO_SINGLETON));
}

function getSignupGateStub(env: AdminWorkerEnv): SignupGateStub {
  return env.SIGNUP_GATE.get(env.SIGNUP_GATE.idFromName(SIGNUP_GATE_SINGLETON));
}

function isSecureRequest(req: Request): boolean {
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return true;
  }
}

function parseLeadStatus(raw: string | undefined): SignupLeadStatus | undefined {
  if (raw === "admitted" || raw === "waitlisted" || raw === "blocked") {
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

async function resolveAdminAuth(
  req: Request,
  env: AdminWorkerEnv,
  admin: AdminStub,
): Promise<AdminSessionInfo | null> {
  const apiToken = env.ADMIN_API_TOKEN?.trim() ?? "";
  const bearer = extractBearerToken(req);
  if (apiToken && bearer && constantTimeEqual(bearer, apiToken)) {
    return { email: "api-token", expiresAt: "" };
  }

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
    "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
}

async function parseJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await req.json();
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return null;
    }
    return Object.fromEntries(Object.entries(raw));
  } catch {
    return null;
  }
}

export function createAdminApp(): Hono<{ Bindings: AdminWorkerEnv }> {
  const app = new Hono<{ Bindings: AdminWorkerEnv }>();

  app.use("*", async (c, next) => {
    await next();
    applySecurityHeaders(c.res.headers);
  });

  app.get("/health", (c) => c.json({ ok: true, service: "mcpfs-admin" }));

  app.get("/", async (c) => {
    const allowlist = parseAdminAllowlist(c.env.ADMIN_EMAILS);
    const admin = getAdminStub(c.env);
    const session = await resolveAdminAuth(c.req.raw, c.env, admin);
    if (!session) {
      return c.html(renderLoginPage({ configured: allowlist.size > 0 }));
    }
    return c.html(renderDashboardPage({ email: session.email }));
  });

  app.post("/api/auth/request", async (c) => {
    if (!isValidCsrfMutation(c.req.raw)) {
      return c.json({ error: "Invalid request origin" }, 403);
    }
    const allowlist = parseAdminAllowlist(c.env.ADMIN_EMAILS);
    if (allowlist.size === 0) {
      return c.json({ error: "ADMIN_EMAILS is not configured" }, 503);
    }
    const body = await parseJsonObject(c.req.raw);
    const email = typeof body?.email === "string" ? normalizeEmail(body.email) : "";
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
    const body = await parseJsonObject(c.req.raw);
    const email = typeof body?.email === "string" ? normalizeEmail(body.email) : "";
    const code = typeof body?.code === "string" ? body.code : "";
    if (!allowlist.has(email)) {
      return c.json({ error: "Invalid or expired code" }, 401);
    }

    const admin = getAdminStub(c.env);
    const verified = await admin.verifyOtp(email, code);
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
    if (c.req.path.startsWith("/api/auth/")) {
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
    const gate = getSignupGateStub(c.env);

    const [analytics, gateRes] = await Promise.all([
      admin.getDashboard(window, { forceRefresh }),
      gate.getStats(),
    ]);
    return c.json({
      analytics,
      signupGate: gateRes.ok ? gateRes.value : null,
      signupGateError: gateRes.ok ? null : gateRes.error,
    });
  });

  app.get("/api/leads", async (c) => {
    const status = parseLeadStatus(c.req.query("status"));
    const rawLimit = Number(c.req.query("limit") ?? 100);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.floor(rawLimit))) : 100;
    const gate = getSignupGateStub(c.env);
    const res = await gate.listLeads({ ...(status ? { status } : {}), limit });
    if (!res.ok) {
      return c.json({ error: res.error }, 500);
    }
    return c.json({ leads: res.value });
  });

  app.post("/api/leads/admit", async (c) => {
    const body = await parseJsonObject(c.req.raw);
    const rawEmails = body?.emails;
    if (!Array.isArray(rawEmails) || rawEmails.length === 0) {
      return c.json({ error: "Provide a non-empty emails array" }, 400);
    }
    const emails = rawEmails.filter((item): item is string => typeof item === "string" && item.includes("@"));
    if (emails.length === 0) {
      return c.json({ error: "No valid emails provided" }, 400);
    }
    const gate = getSignupGateStub(c.env);
    const res = await gate.admitEmails(emails);
    if (!res.ok) {
      return c.json({ error: res.error }, 400);
    }
    return c.json(res.value);
  });

  app.delete("/api/leads/:email", async (c) => {
    const email = decodeURIComponent(c.req.param("email"));
    const gate = getSignupGateStub(c.env);
    const res = await gate.deleteLead(email);
    if (!res.ok) {
      return c.json({ error: res.error }, 400);
    }
    return c.json(res.value);
  });

  app.post("/api/sql", async (c) => {
    const body = await parseJsonObject(c.req.raw);
    const sql = typeof body?.sql === "string" ? body.sql : "";
    const admin = getAdminStub(c.env);
    const res = await admin.runSql(sql);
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
    const body = await parseJsonObject(c.req.raw);
    const name = typeof body?.name === "string" ? body.name : "";
    const sql = typeof body?.sql === "string" ? body.sql : "";
    const admin = getAdminStub(c.env);
    const res = await admin.saveQuery(name, sql);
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

  return app;
}
