import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  canonicalJsonStringify,
  allowsLoopbackEventCallbackHttp,
  deriveSubscriptionId,
  ensureSep3415EventsSchema,
  EVENTS_EXTENSION_ID,
  fanoutSep3415Event,
  handleInternalSep3415Request,
  handleSep3415Method,
  INTERNAL_MCP_EVENTS_PATH,
  MAX_SEP3415_SUBSCRIPTIONS_PER_ACCOUNT,
  MCP_EVENTS_ALLOWED_SERVERS_HEADER,
  MCP_EVENTS_ALLOWED_SKILLS_HEADER,
  MCP_EVENTS_ALLOWED_WORKSPACES_HEADER,
  MCP_EVENTS_ORIGIN_HEADER,
  MCP_EVENTS_PRINCIPAL_HEADER,
  MCP_EVENTS_USER_ID_HEADER,
  processDueSep3415Deliveries,
  queryEarliestSep3415AlarmMs,
  SEP3415_DEFAULT_TTL_MS,
  SEP3415_DELIVERY_BACKOFF_MS,
  SEP3415_ERR_CALLBACK_ENDPOINT,
  SEP3415_ERR_FORBIDDEN,
  SEP3415_ERR_HEADER_MISMATCH,
  SEP3415_ERR_INVALID_PARAMS,
  SEP3415_ERR_NOT_FOUND,
  SEP3415_ERR_RESOURCE_EXHAUSTED,
  SEP3415_ERR_UNSUPPORTED,
  SEP3415_EVENT_TYPES,
  SEP3415_MIN_TTL_MS,
  SEP3415_SECRET_GRACE_WINDOW_MS,
  Sep3415EventsError,
  signStandardWebhook,
  validateStandardWebhookSecret,
  verifyStandardWebhook,
  type Sep3415DeliveryStatus,
  type Sep3415EventOccurrence,
} from "../../src/account/sep3415-events.js";
import type { AccountEvent } from "../../src/account/mcp/ws-events-types.js";
import type { SqlExecLike } from "../../src/account/store.js";
import { base64Encode } from "../../src/secrets.js";
import { isRecord } from "../../src/types.js";

const TEST_ENV = { MCPFS_MASTER_KEY: "test-master-key-for-sep3415-events-v1" };
const TEST_ORIGIN = "https://alice.mcpfs.xyz";
const TEST_USER = "alice";
const TEST_PRINCIPAL = "oauth:sub:alice-1";
const TEST_CALLBACK = "https://receiver.example.com/hooks/events";

function makeWhsec(byteLength = 32, seed = 1): string {
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) {
    bytes[i] = (seed * 31 + i * 17) & 0xff;
  }
  return `whsec_${base64Encode(bytes)}`;
}

const SECRET_A = makeWhsec(32, 1);
const SECRET_B = makeWhsec(32, 2);

function toSqliteParam(v: SqlStorageValue): string | number | Uint8Array | null {
  if (v === null) return null;
  if (typeof v === "string" || typeof v === "number") return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return String(v);
}

function isRecordOfSqlValues(value: unknown): value is Record<string, SqlStorageValue> {
  return isRecord(value);
}

function createRealSqliteSql(): SqlExecLike {
  const db = new DatabaseSync(":memory:");
  const sql: SqlExecLike = {
    exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): T[] } {
      const trimmed = query.trim();
      const upper = trimmed.toUpperCase();
      if (bindings.length === 0 && !upper.startsWith("SELECT") && !upper.includes("RETURNING")) {
        db.exec(trimmed);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(trimmed);
      const params = bindings.map((b) =>
        b === null || typeof b === "string" || typeof b === "number" || b instanceof ArrayBuffer
          ? toSqliteParam(b)
          : null,
      );
      const rawRows: unknown[] =
        upper.startsWith("SELECT") || upper.includes("RETURNING")
          ? stmt.all(...params)
          : (stmt.run(...params), []);
      const rows: T[] = [];
      for (const r of rawRows) {
        if (isRecordOfSqlValues(r)) {
          const plain: Record<string, SqlStorageValue> = {};
          for (const [k, v] of Object.entries(r)) {
            plain[k] = v;
          }
          rows.push(Object.assign(Object.create(null), plain));
        }
      }
      return { toArray: () => rows };
    },
  };
  ensureSep3415EventsSchema(sql);
  return sql;
}

function insertAccountEvent(
  sql: SqlExecLike,
  event: AccountEvent,
  options?: { readonly id?: string; readonly nowMs?: number },
): { readonly seq: number; readonly id: string } {
  const nowMs = options?.nowMs ?? Date.parse(event.at);
  const id = options?.id ?? `evt_${crypto.randomUUID()}`;
  const serverName =
    event.type === "upstream.event" ||
    event.type === "activity.recorded" ||
    event.type === "elicitation.requested" ||
    event.type === "elicitation.resolved"
      ? event.server
      : event.type === "server.changed" || event.type === "resource.changed"
        ? (event.server ?? null)
        : null;
  const resourceUri =
    event.type === "resource.changed"
      ? event.uri
      : event.type === "upstream.event"
        ? (event.uri ?? null)
        : null;
  const eventType = event.type === "upstream.event" ? event.eventType : event.type;
  const rows = sql
    .exec<{ [key: string]: SqlStorageValue; readonly seq: number }>(
      `INSERT INTO account_events (
         id, topic, event_type, server_name, resource_uri, occurred_at, occurred_at_ms, event_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING seq`,
      id,
      event.topic,
      eventType,
      serverName,
      resourceUri,
      event.at,
      nowMs,
      JSON.stringify(event),
    )
    .toArray();
  return { seq: rows[0]?.seq ?? 0, id };
}

function makeUpstreamEvent(
  server: string,
  eventType: string,
  at: string,
  uri?: string,
): AccountEvent {
  return {
    type: "upstream.event",
    topic: "upstream",
    at,
    server,
    subscriptionId: "usub_1",
    eventType,
    ...(uri ? { uri } : {}),
    payload: { ok: true, server, eventType },
  };
}

function makeChallengeFetch(options?: {
  readonly wellKnownReceivers?: readonly string[];
  readonly onDelivery?: (req: {
    readonly url: string;
    readonly headers: Headers;
    readonly rawBody: string;
    readonly body: Record<string, unknown>;
  }) => Response | Promise<Response>;
  readonly challengeResponse?: (challenge: string, headers: Headers, rawBody: string) => Response;
}): {
  readonly fetchImpl: typeof fetch;
  readonly calls: Array<{
    readonly method: string;
    readonly url: string;
    readonly headers: Headers;
    readonly rawBody: string;
  }>;
} {
  const calls: Array<{
    readonly method: string;
    readonly url: string;
    readonly headers: Headers;
    readonly rawBody: string;
  }> = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const rawBody = typeof init?.body === "string" ? init.body : "";
    calls.push({ method, url, headers, rawBody });

    if (url.endsWith("/.well-known/mcp-webhook-receiver.json")) {
      if (options?.wellKnownReceivers) {
        return Response.json({ receivers: options.wellKnownReceivers }, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    }

    let parsed: unknown = {};
    try {
      parsed = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      parsed = {};
    }
    if (isRecord(parsed) && parsed.type === "verification" && typeof parsed.challenge === "string") {
      if (options?.challengeResponse) {
        return options.challengeResponse(parsed.challenge, headers, rawBody);
      }
      return Response.json({ challenge: parsed.challenge }, { status: 200 });
    }

    if (options?.onDelivery && isRecord(parsed)) {
      return options.onDelivery({ url, headers, rawBody, body: parsed });
    }
    return new Response(null, { status: 200 });
  };

  return { fetchImpl, calls };
}

function readOccurrences(raw: unknown): Sep3415EventOccurrence[] {
  if (!Array.isArray(raw)) throw new Error("Expected events array");
  const out: Sep3415EventOccurrence[] = [];
  for (const item of raw) {
    if (
      isRecord(item) &&
      typeof item.eventId === "string" &&
      typeof item.name === "string" &&
      typeof item.timestamp === "string" &&
      isRecord(item.data)
    ) {
      out.push({
        eventId: item.eventId,
        name: item.name,
        timestamp: item.timestamp,
        data: item.data,
        ...("cursor" in item && (typeof item.cursor === "string" || item.cursor === null)
          ? { cursor: item.cursor }
          : {}),
      });
    }
  }
  return out;
}

function readDeliveryStatus(raw: unknown): Sep3415DeliveryStatus {
  if (!isRecord(raw) || typeof raw.active !== "boolean") {
    throw new Error("Expected deliveryStatus object");
  }
  const lastErr =
    raw.lastError === "connection_refused" ||
    raw.lastError === "timeout" ||
    raw.lastError === "tls_error" ||
    raw.lastError === "http_4xx" ||
    raw.lastError === "http_5xx" ||
    raw.lastError === "challenge_failed"
      ? raw.lastError
      : null;
  return {
    active: raw.active,
    ...(typeof raw.lastDeliveryAt === "string" ? { lastDeliveryAt: raw.lastDeliveryAt } : {}),
    lastError: lastErr,
    ...(typeof raw.failedSince === "string" ? { failedSince: raw.failedSince } : {}),
  };
}

async function expectSep3415Error(
  promise: Promise<unknown>,
  expectedCode: number,
  expectedData?: Record<string, unknown>,
): Promise<Sep3415EventsError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(Sep3415EventsError);
    if (err instanceof Sep3415EventsError) {
      expect(err.code).toBe(expectedCode);
      if (expectedData !== undefined) {
        expect(err.data).toMatchObject(expectedData);
      }
      return err;
    }
  }
  throw new Error(`Expected Sep3415EventsError(${expectedCode}) but resolved`);
}

describe("SEP-3415 constants & descriptors (events/list)", () => {
  it("exports all required constants, error codes, and 7 event type descriptors", async () => {
    expect(EVENTS_EXTENSION_ID).toBe("io.modelcontextprotocol/events");
    expect(INTERNAL_MCP_EVENTS_PATH).toBe("/internal/mcp-events");
    expect(SEP3415_ERR_INVALID_PARAMS).toBe(-32602);
    expect(SEP3415_ERR_HEADER_MISMATCH).toBe(-32020);
    expect(SEP3415_ERR_NOT_FOUND).toBe(-32023);
    expect(SEP3415_ERR_FORBIDDEN).toBe(-32024);
    expect(SEP3415_ERR_RESOURCE_EXHAUSTED).toBe(-32025);
    expect(SEP3415_ERR_UNSUPPORTED).toBe(-32026);
    expect(SEP3415_ERR_CALLBACK_ENDPOINT).toBe(-32027);

    const sql = createRealSqliteSql();
    const res = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/list",
      rpcParams: {},
    });

    expect(res.resultType).toBe("complete");
    expect(res.events).toEqual(SEP3415_EVENT_TYPES);
    const names = SEP3415_EVENT_TYPES.map((e) => e.name);
    expect(names).toEqual([
      "upstream.event",
      "resource.changed",
      "server.changed",
      "elicitation.requested",
      "elicitation.resolved",
      "workspace.changed",
      "activity.recorded",
    ]);
    for (const ev of SEP3415_EVENT_TYPES) {
      expect(ev.delivery).toEqual(["webhook", "poll"]);
      expect(ev.description.length).toBeGreaterThan(0);
      expect(ev.inputSchema.type).toBe("object");
      expect(ev.inputSchema.additionalProperties).toBe(false);
      expect(ev.payloadSchema.type).toBe("object");
    }
  });
});

describe("Standard Webhooks crypto helpers & canonical keys", () => {
  it("validates whsec_ secrets strictly (24..64 decoded bytes)", () => {
    expect(validateStandardWebhookSecret(makeWhsec(24)).byteLength).toBe(24);
    expect(validateStandardWebhookSecret(makeWhsec(32)).byteLength).toBe(32);
    expect(validateStandardWebhookSecret(makeWhsec(64)).byteLength).toBe(64);

    for (const bad of [
      "",
      "secret_not_whsec",
      "whsec_short",
      makeWhsec(23),
      makeWhsec(65),
      "whsec_not-valid-base64-chars-!!!!!!!!!!!!!!!!!",
    ]) {
      expect(() => validateStandardWebhookSecret(bad)).toThrow(Sep3415EventsError);
      try {
        validateStandardWebhookSecret(bad);
      } catch (err) {
        expect(err).toBeInstanceOf(Sep3415EventsError);
        if (err instanceof Sep3415EventsError) {
          expect(err.code).toBe(SEP3415_ERR_INVALID_PARAMS);
        }
      }
    }
  });

  it("signs, verifies, enforces timestamp skew, and supports multi-signature headers", async () => {
    const webhookId = "msg_0123456789abcdef01234567";
    const ts = 1_740_000_000;
    const rawBody = '{"eventId":"evt_1","name":"server.changed"}';

    const singleSig = await signStandardWebhook([SECRET_A], webhookId, ts, rawBody);
    expect(singleSig.startsWith("v1,")).toBe(true);
    expect(singleSig.includes(" ")).toBe(false);

    expect(
      await verifyStandardWebhook({
        secrets: [SECRET_A],
        webhookId,
        timestampSec: ts,
        rawBody,
        signatureHeader: singleSig,
        nowSec: ts + 60,
      }),
    ).toBe(true);

    // Wrong secret fails
    expect(
      await verifyStandardWebhook({
        secrets: [SECRET_B],
        webhookId,
        timestampSec: ts,
        rawBody,
        signatureHeader: singleSig,
        nowSec: ts + 60,
      }),
    ).toBe(false);

    // Tampered body fails
    expect(
      await verifyStandardWebhook({
        secrets: [SECRET_A],
        webhookId,
        timestampSec: ts,
        rawBody: `${rawBody} `,
        signatureHeader: singleSig,
        nowSec: ts + 60,
      }),
    ).toBe(false);

    // Beyond 300s skew fails
    expect(
      await verifyStandardWebhook({
        secrets: [SECRET_A],
        webhookId,
        timestampSec: ts,
        rawBody,
        signatureHeader: singleSig,
        nowSec: ts + 301,
      }),
    ).toBe(false);

    // Dual-signature rotation header verifies under either secret
    const dualSig = await signStandardWebhook([SECRET_B, SECRET_A], webhookId, ts, rawBody);
    expect(dualSig.split(" ").length).toBe(2);
    expect(
      await verifyStandardWebhook({
        secrets: [SECRET_A],
        webhookId,
        timestampSec: ts,
        rawBody,
        signatureHeader: dualSig,
        nowSec: ts,
      }),
    ).toBe(true);
    expect(
      await verifyStandardWebhook({
        secrets: [SECRET_B],
        webhookId,
        timestampSec: ts,
        rawBody,
        signatureHeader: dualSig,
        nowSec: ts,
      }),
    ).toBe(true);
  });

  it("canonicalizes nested objects and derives deterministic sub_<24hex> IDs", async () => {
    const a = canonicalJsonStringify({ z: 1, a: { c: 3, b: 2 }, arr: [{ y: 1, x: 2 }] });
    const b = canonicalJsonStringify({ arr: [{ x: 2, y: 1 }], a: { b: 2, c: 3 }, z: 1 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"b":2,"c":3},"arr":[{"x":2,"y":1}],"z":1}');

    const id1 = await deriveSubscriptionId(TEST_PRINCIPAL, TEST_CALLBACK, "upstream.event", a);
    const id2 = await deriveSubscriptionId(TEST_PRINCIPAL, TEST_CALLBACK, "upstream.event", b);
    const idOtherPrincipal = await deriveSubscriptionId("other", TEST_CALLBACK, "upstream.event", a);
    expect(id1).toMatch(/^sub_[0-9a-f]{24}$/);
    expect(id1).toBe(id2);
    expect(id1).not.toBe(idOtherPrincipal);
  });
});

describe("events/poll (stateless polling)", () => {
  it("handles cursor:null bootstrap, incremental polling, maxAgeMs truncation, maxEvents pagination, and scopes", async () => {
    const sql = createRealSqliteSql();
    const t0 = 1_740_000_000_000;

    insertAccountEvent(sql, makeUpstreamEvent("github", "push", new Date(t0).toISOString()), {
      id: "evt_old_1",
      nowMs: t0,
    });

    // Bootstrap with cursor: null -> empty events, head cursor = seq:1, truncated: false
    const boot = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/poll",
      rpcParams: { name: "upstream.event", arguments: { server: "github" }, cursor: null },
      nowMs: t0 + 1_000,
    });
    expect(boot).toMatchObject({
      resultType: "complete",
      events: [],
      cursor: "seq:1",
      truncated: false,
      hasMore: false,
    });
    expect(typeof boot.nextPollMs).toBe("number");

    // Insert 4 more events: 3 matching github, 1 stripe
    insertAccountEvent(sql, makeUpstreamEvent("github", "push", new Date(t0 + 10_000).toISOString()), {
      id: "evt_gh_2",
      nowMs: t0 + 10_000,
    });
    insertAccountEvent(sql, makeUpstreamEvent("stripe", "invoice.paid", new Date(t0 + 20_000).toISOString()), {
      id: "evt_st_3",
      nowMs: t0 + 20_000,
    });
    insertAccountEvent(sql, makeUpstreamEvent("github", "pull_request", new Date(t0 + 30_000).toISOString()), {
      id: "evt_gh_4",
      nowMs: t0 + 30_000,
    });
    insertAccountEvent(sql, makeUpstreamEvent("github", "push", new Date(t0 + 40_000).toISOString()), {
      id: "evt_gh_5",
      nowMs: t0 + 40_000,
    });

    // Paginate with maxEvents: 2
    const page1 = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/poll",
      rpcParams: {
        name: "upstream.event",
        arguments: { server: "github" },
        cursor: "seq:1",
        maxEvents: 2,
      },
      nowMs: t0 + 50_000,
    });
    expect(page1.hasMore).toBe(true);
    expect(page1.truncated).toBe(false);
    expect(page1.cursor).toBe("seq:4");
    const page1Events = readOccurrences(page1.events);
    expect(page1Events.map((e) => e.eventId)).toEqual(["evt_gh_2", "evt_gh_4"]);
    // Per SEP-3415, poll items MUST NOT carry per-item cursor
    for (const ev of page1Events) {
      expect("cursor" in ev).toBe(false);
    }

    // Drain remainder
    const page2 = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/poll",
      rpcParams: {
        name: "upstream.event",
        arguments: { server: "github" },
        cursor: page1.cursor,
        maxEvents: 2,
      },
      nowMs: t0 + 50_000,
    });
    expect(page2.hasMore).toBe(false);
    expect(page2.cursor).toBe("seq:5");
    expect(readOccurrences(page2.events).map((e) => e.eventId)).toEqual(["evt_gh_5"]);

    // maxAgeMs skips older events and sets truncated: true
    const bounded = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/poll",
      rpcParams: {
        name: "upstream.event",
        cursor: "seq:0",
        maxAgeMs: 15_000,
      },
      nowMs: t0 + 50_000,
    });
    expect(bounded.truncated).toBe(true);
    expect(readOccurrences(bounded.events).map((e) => e.eventId)).toEqual(["evt_gh_5"]);

    // Token scope filtering (allowedServers: ["stripe"] hides github events)
    const scoped = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: { allowedServers: ["stripe"] },
      method: "events/poll",
      rpcParams: {
        name: "upstream.event",
        cursor: "seq:0",
      },
      nowMs: t0 + 50_000,
    });
    expect(readOccurrences(scoped.events).map((e) => e.eventId)).toEqual(["evt_st_3"]);

    // Explicitly polling a disallowed server returns Forbidden (-32024)
    await expectSep3415Error(
      handleSep3415Method({
        sql,
        env: TEST_ENV,
        principal: TEST_PRINCIPAL,
        userId: TEST_USER,
        origin: TEST_ORIGIN,
        scopes: { allowedServers: ["stripe"] },
        method: "events/poll",
        rpcParams: { name: "upstream.event", arguments: { server: "github" }, cursor: null },
      }),
      SEP3415_ERR_FORBIDDEN,
    );
  });
});

describe("trusted local account event callbacks", () => {
  it.each(["http://localhost:8791", "http://127.0.0.1:8791", "http://[::1]:8791", "https://localhost"])(
    "enables the existing loopback option only for local account origin %s", (origin) => {
      expect(allowsLoopbackEventCallbackHttp(origin)).toBe(true);
    },
  );

  it.each([TEST_ORIGIN, "https://localhost.example.com", "http://127.0.0.1.example.com",
    "http://192.168.1.1", "http://user@localhost", "file://localhost", "not a URL", ""])(
    "keeps loopback callback permission disabled for %s", (origin) => {
      expect(allowsLoopbackEventCallbackHttp(origin)).toBe(false);
    },
  );

  async function subscribeLocal(sql: SqlExecLike, origin: string, callback: string, fetchImpl: typeof fetch) {
    return handleInternalSep3415Request({
      sql, env: TEST_ENV, fetchImpl,
      allowLoopbackHttp: allowsLoopbackEventCallbackHttp(origin),
      request: new Request(`https://account.internal${INTERNAL_MCP_EVENTS_PATH}`, {
        method: "POST",
        headers: {
          [MCP_EVENTS_ORIGIN_HEADER]: origin,
          [MCP_EVENTS_USER_ID_HEADER]: TEST_USER,
          [MCP_EVENTS_PRINCIPAL_HEADER]: TEST_PRINCIPAL,
        },
        body: JSON.stringify({ method: "events/subscribe", params: {
          name: "upstream.event", arguments: { server: "incoming:orders" },
          delivery: { mode: "webhook", url: callback, secret: SECRET_A },
          // A caller-controlled flag cannot activate the trusted Account option.
          allowLoopbackHttp: true,
        } }),
      }),
    });
  }

  it("subscribes and durably delivers through the existing loopback callback path", async () => {
    const sql = createRealSqliteSql();
    const origin = "http://127.0.0.1:8791";
    const { fetchImpl, calls } = makeChallengeFetch();
    const response = await subscribeLocal(sql, origin, "http://127.0.0.1:54321/hooks", fetchImpl);
    expect(await response.json()).toMatchObject({ ok: true, result: { resultType: "complete" } });
    const nowMs = Date.now();
    const event = makeUpstreamEvent("incoming:orders", "incoming.order.created", new Date(nowMs).toISOString());
    const recorded = insertAccountEvent(sql, event, { nowMs });
    fanoutSep3415Event({ sql, env: TEST_ENV, eventSeq: recorded.seq, eventId: recorded.id, event, origin, nowMs });
    const beforeDelivery = calls.length;
    await processDueSep3415Deliveries({ sql, env: TEST_ENV, origin, nowMs, fetchImpl,
      allowLoopbackHttp: allowsLoopbackEventCallbackHttp(origin) });
    expect(calls.slice(beforeDelivery)).toHaveLength(1);
    expect(calls.at(-1)?.url).toBe("http://127.0.0.1:54321/hooks");
    expect(sql.exec("SELECT status FROM mcp_event_deliveries").toArray()).toEqual([]);
    expect(sql.exec("SELECT last_delivery_at FROM mcp_event_subscriptions").toArray()[0]?.last_delivery_at).toBe(new Date(nowMs).toISOString());
  });

  it("public accounts reject loopback/private callbacks even with sender-requested opt-in", async () => {
    for (const callback of ["http://127.0.0.1:54321/hooks", "https://127.0.0.1/hooks", "http://receiver.example.com/hooks"]) {
      const sql = createRealSqliteSql();
      const { fetchImpl, calls } = makeChallengeFetch();
      const response = await subscribeLocal(sql, TEST_ORIGIN, callback, fetchImpl);
      expect(await response.json()).toMatchObject({ ok: false, code: SEP3415_ERR_INVALID_PARAMS });
      expect(calls).toHaveLength(0);
    }
  });

  it("local accounts still reject non-loopback HTTP and private-network HTTPS callbacks", async () => {
    for (const callback of ["http://receiver.example.com/hooks", "https://192.168.1.10/hooks"]) {
      const { fetchImpl, calls } = makeChallengeFetch();
      const response = await subscribeLocal(createRealSqliteSql(), "http://localhost:8791", callback, fetchImpl);
      expect(await response.json()).toMatchObject({ ok: false, code: SEP3415_ERR_INVALID_PARAMS });
      expect(calls).toHaveLength(0);
    }
  });

  it("the durable delivery worker also blocks loopback when account origin is public", async () => {
    const sql = createRealSqliteSql();
    const localOrigin = "http://127.0.0.1:8791";
    const { fetchImpl, calls } = makeChallengeFetch();
    expect(await (await subscribeLocal(sql, localOrigin, "http://127.0.0.1:54321/hooks", fetchImpl)).json()).toMatchObject({ ok: true });
    const nowMs = Date.now();
    const event = makeUpstreamEvent("incoming:orders", "incoming.order.created", new Date(nowMs).toISOString());
    const recorded = insertAccountEvent(sql, event, { nowMs });
    fanoutSep3415Event({ sql, env: TEST_ENV, eventSeq: recorded.seq, eventId: recorded.id, event, origin: localOrigin, nowMs });
    const beforeDelivery = calls.length;
    await processDueSep3415Deliveries({ sql, env: TEST_ENV, origin: TEST_ORIGIN, nowMs, fetchImpl,
      allowLoopbackHttp: allowsLoopbackEventCallbackHttp(TEST_ORIGIN) });
    expect(calls).toHaveLength(beforeDelivery);
    expect(sql.exec("SELECT status FROM mcp_event_deliveries").toArray()[0]?.status).toBe("abandoned");
  });
});

describe("events/subscribe & endpoint verification", () => {
  it("verifies via /.well-known/mcp-webhook-receiver.json without sending a challenge POST", async () => {
    const sql = createRealSqliteSql();
    const { fetchImpl, calls } = makeChallengeFetch({
      wellKnownReceivers: ["/hooks/"],
    });
    const nowMs = 1_740_000_000_000;

    const res = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "upstream.event",
        arguments: { server: "github", eventType: "push" },
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        ttlMs: 3_600_000,
      },
      nowMs,
      fetchImpl,
    });

    expect(res.resultType).toBe("complete");
    expect(res.id).toMatch(/^sub_[0-9a-f]{24}$/);
    expect(res.refreshBefore).toBe(new Date(nowMs + 3_600_000).toISOString());
    expect(res.cursor).toBe("seq:0");
    expect(res.truncated).toBe(false);
    expect("deliveryStatus" in res).toBe(false);

    // Only GET /.well-known/mcp-webhook-receiver.json was called; no challenge POST
    expect(calls.length).toBe(1);
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.url).toBe("https://receiver.example.com/.well-known/mcp-webhook-receiver.json");
  });

  it("falls back to signed challenge handshake, caches per (principal, url), and rejects mismatch with -32027", async () => {
    const sql = createRealSqliteSql();
    const nowMs = 1_740_000_000_000;

    // 1. Challenge mismatch -> CallbackEndpointError (-32027) with reason: "challenge_failed"
    const badMock = makeChallengeFetch({
      challengeResponse: () => Response.json({ challenge: "wrong-nonce" }, { status: 200 }),
    });
    await expectSep3415Error(
      handleSep3415Method({
        sql,
        env: TEST_ENV,
        principal: TEST_PRINCIPAL,
        userId: TEST_USER,
        origin: TEST_ORIGIN,
        scopes: {},
        method: "events/subscribe",
        rpcParams: {
          name: "server.changed",
          delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        },
        nowMs,
        fetchImpl: badMock.fetchImpl,
      }),
      SEP3415_ERR_CALLBACK_ENDPOINT,
      { reason: "challenge_failed" },
    );

    // 2. Valid challenge handshake verifies signature and echoes nonce
    let verifiedChallengeHeader = false;
    const goodMock = makeChallengeFetch({
      challengeResponse: (challenge, headers, rawBody) => {
        const webhookId = headers.get("webhook-id") ?? "";
        const ts = Number(headers.get("webhook-timestamp") ?? "0");
        const sig = headers.get("webhook-signature");
        const subId = headers.get("x-mcp-subscription-id") ?? "";
        expect(webhookId).toMatch(/^msg_verification_[0-9a-f]{24}$/);
        expect(subId).toMatch(/^sub_[0-9a-f]{24}$/);
        expect(ts).toBe(Math.floor(nowMs / 1000));
        expect(sig?.startsWith("v1,")).toBe(true);
        expect(JSON.parse(rawBody)).toEqual({ type: "verification", challenge });
        verifiedChallengeHeader = true;
        return Response.json({ challenge }, { status: 200 });
      },
    });

    const subRes = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "server.changed",
        arguments: { effect: "synced", server: "github" },
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
      },
      nowMs,
      fetchImpl: goodMock.fetchImpl,
    });
    expect(verifiedChallengeHeader).toBe(true);
    expect(goodMock.calls.length).toBe(2); // well-known 404 + challenge POST

    // Verify Standard Webhooks signature on the recorded challenge POST
    const challengeCall = goodMock.calls[1];
    expect(
      await verifyStandardWebhook({
        secrets: [SECRET_A],
        webhookId: challengeCall?.headers.get("webhook-id") ?? "",
        timestampSec: Number(challengeCall?.headers.get("webhook-timestamp") ?? "0"),
        rawBody: challengeCall?.rawBody ?? "",
        signatureHeader: challengeCall?.headers.get("webhook-signature") ?? null,
        nowSec: Math.floor(nowMs / 1000),
      }),
    ).toBe(true);

    // 3. Re-subscribing with different key order refreshes the SAME id & skips re-verification
    const refreshRes = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "server.changed",
        arguments: { server: "github", effect: "synced" },
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        ttlMs: 120_000,
      },
      nowMs: nowMs + 10_000,
      fetchImpl: goodMock.fetchImpl,
    });
    expect(refreshRes.id).toBe(subRes.id);
    expect(goodMock.calls.length).toBe(2); // cached verification!
    expect(refreshRes.refreshBefore).toBe(new Date(nowMs + 10_000 + 120_000).toISOString());
    const status = readDeliveryStatus(refreshRes.deliveryStatus);
    expect(status).toEqual({ active: true, lastError: null });
  });

  it("handles TTL negotiation (default 24h, floor clamp 60s, no-expiry null) and validation errors", async () => {
    const sql = createRealSqliteSql();
    const { fetchImpl } = makeChallengeFetch({ wellKnownReceivers: ["/hooks/"] });
    const nowMs = 1_740_000_000_000;

    // Default TTL -> 24h
    const defSub = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "workspace.changed",
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
      },
      nowMs,
      fetchImpl,
    });
    expect(defSub.refreshBefore).toBe(new Date(nowMs + SEP3415_DEFAULT_TTL_MS).toISOString());

    // Short finite ttlMs -> clamped to floor 60s
    const shortSub = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "workspace.changed",
        arguments: { workspace: "alpha" },
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        ttlMs: 5_000,
      },
      nowMs,
      fetchImpl,
    });
    expect(shortSub.refreshBefore).toBe(new Date(nowMs + SEP3415_MIN_TTL_MS).toISOString());

    // ttlMs: null -> refreshBefore: null (no expiry)
    const permSub = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "workspace.changed",
        arguments: { workspace: "beta" },
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        ttlMs: null,
      },
      nowMs,
      fetchImpl,
    });
    expect(permSub.refreshBefore).toBeNull();

    // Missing principal -> Forbidden (-32024)
    await expectSep3415Error(
      handleSep3415Method({
        sql,
        env: TEST_ENV,
        principal: "",
        userId: TEST_USER,
        origin: TEST_ORIGIN,
        scopes: {},
        method: "events/subscribe",
        rpcParams: {
          name: "workspace.changed",
          delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        },
        nowMs,
        fetchImpl,
      }),
      SEP3415_ERR_FORBIDDEN,
    );

    // Unknown event name -> NotFound (-32023) { kind: "event" }
    await expectSep3415Error(
      handleSep3415Method({
        sql,
        env: TEST_ENV,
        principal: TEST_PRINCIPAL,
        userId: TEST_USER,
        origin: TEST_ORIGIN,
        scopes: {},
        method: "events/subscribe",
        rpcParams: {
          name: "unknown.event",
          delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        },
        nowMs,
        fetchImpl,
      }),
      SEP3415_ERR_NOT_FOUND,
      { kind: "event" },
    );

    // Unsupported delivery mode -> Unsupported (-32026) { feature: "deliveryMode", value: "push" }
    await expectSep3415Error(
      handleSep3415Method({
        sql,
        env: TEST_ENV,
        principal: TEST_PRINCIPAL,
        userId: TEST_USER,
        origin: TEST_ORIGIN,
        scopes: {},
        method: "events/subscribe",
        rpcParams: {
          name: "workspace.changed",
          delivery: { mode: "push", url: TEST_CALLBACK, secret: SECRET_A },
        },
        nowMs,
        fetchImpl,
      }),
      SEP3415_ERR_UNSUPPORTED,
      { feature: "deliveryMode", value: "push" },
    );

    // Non-HTTPS or SSRF URL -> InvalidParams (-32602)
    await expectSep3415Error(
      handleSep3415Method({
        sql,
        env: TEST_ENV,
        principal: TEST_PRINCIPAL,
        userId: TEST_USER,
        origin: TEST_ORIGIN,
        scopes: {},
        method: "events/subscribe",
        rpcParams: {
          name: "workspace.changed",
          delivery: { mode: "webhook", url: "http://169.254.169.254/latest", secret: SECRET_A },
        },
        nowMs,
        fetchImpl,
      }),
      SEP3415_ERR_INVALID_PARAMS,
    );
  });

  it("enforces max 32 subscriptions with ResourceExhausted (-32025)", async () => {
    const sql = createRealSqliteSql();
    const { fetchImpl } = makeChallengeFetch({ wellKnownReceivers: ["/hooks/"] });
    const nowMs = 1_740_000_000_000;

    for (let i = 0; i < MAX_SEP3415_SUBSCRIPTIONS_PER_ACCOUNT; i++) {
      await handleSep3415Method({
        sql,
        env: TEST_ENV,
        principal: TEST_PRINCIPAL,
        userId: TEST_USER,
        origin: TEST_ORIGIN,
        scopes: {},
        method: "events/subscribe",
        rpcParams: {
          name: "workspace.changed",
          arguments: { workspace: `ws-${i}` },
          delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        },
        nowMs,
        fetchImpl,
      });
    }

    await expectSep3415Error(
      handleSep3415Method({
        sql,
        env: TEST_ENV,
        principal: TEST_PRINCIPAL,
        userId: TEST_USER,
        origin: TEST_ORIGIN,
        scopes: {},
        method: "events/subscribe",
        rpcParams: {
          name: "workspace.changed",
          arguments: { workspace: "ws-overflow" },
          delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        },
        nowMs,
        fetchImpl,
      }),
      SEP3415_ERR_RESOURCE_EXHAUSTED,
      { limit: "subscriptions", max: MAX_SEP3415_SUBSCRIPTIONS_PER_ACCOUNT },
    );
  });
});

describe("Webhook delivery, dual-sig rotation, retries, 410/413, watermarks, & TTL expiry", () => {
  it("dual-signs during the 5-minute secret rotation grace window and stops after expiry", async () => {
    const sql = createRealSqliteSql();
    const delivered: Array<{ readonly headers: Headers; readonly rawBody: string }> = [];
    const { fetchImpl } = makeChallengeFetch({
      wellKnownReceivers: ["/hooks/"],
      onDelivery: ({ headers, rawBody }) => {
        delivered.push({ headers, rawBody });
        return new Response(null, { status: 200 });
      },
    });
    const t0 = 1_740_000_000_000;

    // Subscribe with SECRET_A
    await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "activity.recorded",
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
      },
      nowMs: t0,
      fetchImpl,
    });

    // Rotate to SECRET_B at t0 + 10_000
    await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "activity.recorded",
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_B },
      },
      nowMs: t0 + 10_000,
      fetchImpl,
    });

    // Deliver event WITHIN 5-minute grace window -> verifies under BOTH SECRET_A and SECRET_B
    const ev1: AccountEvent = {
      type: "activity.recorded",
      topic: "activity",
      at: new Date(t0 + 60_000).toISOString(),
      server: "github",
      tool: "list_issues",
      status: "ok",
    };
    const rec1 = insertAccountEvent(sql, ev1, { nowMs: t0 + 60_000 });
    fanoutSep3415Event({
      sql,
      env: TEST_ENV,
      eventSeq: rec1.seq,
      eventId: rec1.id,
      event: ev1,
      origin: TEST_ORIGIN,
      nowMs: t0 + 60_000,
    });
    await processDueSep3415Deliveries({
      sql,
      env: TEST_ENV,
      origin: TEST_ORIGIN,
      nowMs: t0 + 60_000,
      fetchImpl,
    });

    expect(delivered.length).toBe(1);
    const d1 = delivered[0];
    const sig1 = d1?.headers.get("webhook-signature") ?? "";
    expect(sig1.split(" ").length).toBe(2);
    expect(
      await verifyStandardWebhook({
        secrets: [SECRET_A],
        webhookId: d1?.headers.get("webhook-id") ?? "",
        timestampSec: Number(d1?.headers.get("webhook-timestamp") ?? "0"),
        rawBody: d1?.rawBody ?? "",
        signatureHeader: sig1,
        nowSec: Math.floor((t0 + 60_000) / 1000),
      }),
    ).toBe(true);
    expect(
      await verifyStandardWebhook({
        secrets: [SECRET_B],
        webhookId: d1?.headers.get("webhook-id") ?? "",
        timestampSec: Number(d1?.headers.get("webhook-timestamp") ?? "0"),
        rawBody: d1?.rawBody ?? "",
        signatureHeader: sig1,
        nowSec: Math.floor((t0 + 60_000) / 1000),
      }),
    ).toBe(true);

    // Deliver event AFTER 5-minute grace window -> verifies ONLY under SECRET_B
    const afterGraceMs = t0 + 10_000 + SEP3415_SECRET_GRACE_WINDOW_MS + 1_000;
    const ev2: AccountEvent = {
      type: "activity.recorded",
      topic: "activity",
      at: new Date(afterGraceMs).toISOString(),
      server: "github",
      tool: "get_pr",
      status: "ok",
    };
    const rec2 = insertAccountEvent(sql, ev2, { nowMs: afterGraceMs });
    fanoutSep3415Event({
      sql,
      env: TEST_ENV,
      eventSeq: rec2.seq,
      eventId: rec2.id,
      event: ev2,
      origin: TEST_ORIGIN,
      nowMs: afterGraceMs,
    });
    await processDueSep3415Deliveries({
      sql,
      env: TEST_ENV,
      origin: TEST_ORIGIN,
      nowMs: afterGraceMs,
      fetchImpl,
    });

    expect(delivered.length).toBe(2);
    const d2 = delivered[1];
    const sig2 = d2?.headers.get("webhook-signature") ?? "";
    expect(sig2.split(" ").length).toBe(1);
    expect(
      await verifyStandardWebhook({
        secrets: [SECRET_A],
        webhookId: d2?.headers.get("webhook-id") ?? "",
        timestampSec: Number(d2?.headers.get("webhook-timestamp") ?? "0"),
        rawBody: d2?.rawBody ?? "",
        signatureHeader: sig2,
        nowSec: Math.floor(afterGraceMs / 1000),
      }),
    ).toBe(false);
    expect(
      await verifyStandardWebhook({
        secrets: [SECRET_B],
        webhookId: d2?.headers.get("webhook-id") ?? "",
        timestampSec: Number(d2?.headers.get("webhook-timestamp") ?? "0"),
        rawBody: d2?.rawBody ?? "",
        signatureHeader: sig2,
        nowSec: Math.floor(afterGraceMs / 1000),
      }),
    ).toBe(true);
  });

  it("reuses webhook-id and regenerates timestamp/signature on retries, and preserves safe watermark cursors", async () => {
    const sql = createRealSqliteSql();
    const attemptsByEvent = new Map<string, Array<{ id: string; ts: string; sig: string; cursor: string }>>();
    let failEvent1 = true;

    const { fetchImpl } = makeChallengeFetch({
      wellKnownReceivers: ["/hooks/"],
      onDelivery: ({ headers, body }) => {
        const eventId = String(body.eventId ?? "");
        const list = attemptsByEvent.get(eventId) ?? [];
        list.push({
          id: headers.get("webhook-id") ?? "",
          ts: headers.get("webhook-timestamp") ?? "",
          sig: headers.get("webhook-signature") ?? "",
          cursor: String(body.cursor ?? ""),
        });
        attemptsByEvent.set(eventId, list);
        if (eventId === "evt_1" && failEvent1) {
          return new Response("Server Error", { status: 503 });
        }
        return new Response(null, { status: 200 });
      },
    });
    const t0 = 1_740_000_000_000;

    await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "upstream.event",
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
      },
      nowMs: t0,
      fetchImpl,
    });

    const ev1 = makeUpstreamEvent("github", "push", new Date(t0 + 1_000).toISOString());
    const ev2 = makeUpstreamEvent("github", "push", new Date(t0 + 2_000).toISOString());
    const r1 = insertAccountEvent(sql, ev1, { id: "evt_1", nowMs: t0 + 1_000 });
    const r2 = insertAccountEvent(sql, ev2, { id: "evt_2", nowMs: t0 + 2_000 });
    fanoutSep3415Event({ sql, env: TEST_ENV, eventSeq: r1.seq, eventId: r1.id, event: ev1, origin: TEST_ORIGIN, nowMs: t0 + 2_000 });
    fanoutSep3415Event({ sql, env: TEST_ENV, eventSeq: r2.seq, eventId: r2.id, event: ev2, origin: TEST_ORIGIN, nowMs: t0 + 2_000 });

    // First run: evt_1 fails (503 -> retried), evt_2 succeeds with safe watermark cursor seq:0 (NOT seq:2!)
    const run1 = await processDueSep3415Deliveries({
      sql,
      env: TEST_ENV,
      origin: TEST_ORIGIN,
      nowMs: t0 + 2_000,
      fetchImpl,
    });
    expect(run1).toMatchObject({ attempted: 2, delivered: 1, retried: 1, abandoned: 0 });
    expect(attemptsByEvent.get("evt_2")?.[0]?.cursor).toBe("seq:0");

    // Retry evt_1 after backoff (5_000ms) -> succeeds, reuses webhook-id, new timestamp & signature!
    failEvent1 = false;
    const retryTime = t0 + 2_000 + (SEP3415_DELIVERY_BACKOFF_MS[0] ?? 5_000);
    const run2 = await processDueSep3415Deliveries({
      sql,
      env: TEST_ENV,
      origin: TEST_ORIGIN,
      nowMs: retryTime,
      fetchImpl,
    });
    expect(run2).toMatchObject({ attempted: 1, delivered: 1, retried: 0, abandoned: 0 });

    const evt1Attempts = attemptsByEvent.get("evt_1") ?? [];
    expect(evt1Attempts.length).toBe(2);
    expect(evt1Attempts[0]?.id).toBe(evt1Attempts[1]?.id);
    expect(evt1Attempts[0]?.ts).not.toBe(evt1Attempts[1]?.ts);
    expect(evt1Attempts[0]?.sig).not.toBe(evt1Attempts[1]?.sig);
    expect(evt1Attempts[1]?.cursor).toBe("seq:1");

    // Refresh now advances safe watermark cursor to head seq:2
    const refreshed = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "upstream.event",
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
      },
      nowMs: retryTime + 1_000,
      fetchImpl,
    });
    expect(refreshed.cursor).toBe("seq:2");
    expect(readDeliveryStatus(refreshed.deliveryStatus).lastError).toBeNull();
  });

  it("abandons a single delivery on 410 or 413 without deleting the subscription", async () => {
    const sql = createRealSqliteSql();
    let nextStatus = 410;
    const { fetchImpl } = makeChallengeFetch({
      wellKnownReceivers: ["/hooks/"],
      onDelivery: () => new Response(null, { status: nextStatus }),
    });
    const t0 = 1_740_000_000_000;

    await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "server.changed",
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
      },
      nowMs: t0,
      fetchImpl,
    });

    const ev1: AccountEvent = { type: "server.changed", topic: "servers", at: new Date(t0 + 1000).toISOString(), server: "s1", effect: "synced" };
    const r1 = insertAccountEvent(sql, ev1, { nowMs: t0 + 1000 });
    fanoutSep3415Event({ sql, env: TEST_ENV, eventSeq: r1.seq, eventId: r1.id, event: ev1, origin: TEST_ORIGIN, nowMs: t0 + 1000 });
    const res410 = await processDueSep3415Deliveries({ sql, env: TEST_ENV, origin: TEST_ORIGIN, nowMs: t0 + 1000, fetchImpl });
    expect(res410).toMatchObject({ attempted: 1, delivered: 0, retried: 0, abandoned: 1 });

    // Next event gets 413 -> abandoned, subscription STILL alive
    nextStatus = 413;
    const ev2: AccountEvent = { type: "server.changed", topic: "servers", at: new Date(t0 + 2000).toISOString(), server: "s1", effect: "synced" };
    const r2 = insertAccountEvent(sql, ev2, { nowMs: t0 + 2000 });
    const fan2 = fanoutSep3415Event({ sql, env: TEST_ENV, eventSeq: r2.seq, eventId: r2.id, event: ev2, origin: TEST_ORIGIN, nowMs: t0 + 2000 });
    expect(fan2.queuedDeliveries).toBe(1);
    const res413 = await processDueSep3415Deliveries({ sql, env: TEST_ENV, origin: TEST_ORIGIN, nowMs: t0 + 2000, fetchImpl });
    expect(res413).toMatchObject({ attempted: 1, delivered: 0, retried: 0, abandoned: 1 });

    // Third event gets 200 -> subscription still delivers normally!
    nextStatus = 200;
    const ev3: AccountEvent = { type: "server.changed", topic: "servers", at: new Date(t0 + 3000).toISOString(), server: "s1", effect: "synced" };
    const r3 = insertAccountEvent(sql, ev3, { nowMs: t0 + 3000 });
    fanoutSep3415Event({ sql, env: TEST_ENV, eventSeq: r3.seq, eventId: r3.id, event: ev3, origin: TEST_ORIGIN, nowMs: t0 + 3000 });
    const res200 = await processDueSep3415Deliveries({ sql, env: TEST_ENV, origin: TEST_ORIGIN, nowMs: t0 + 3000, fetchImpl });
    expect(res200).toMatchObject({ attempted: 1, delivered: 1, retried: 0, abandoned: 0 });
  });

  it("replays missed events on new subscribe with cursor, cleans up expired finite-TTL subs, and unsubscribes by canonical key", async () => {
    const sql = createRealSqliteSql();
    const receivedIds: string[] = [];
    const { fetchImpl } = makeChallengeFetch({
      wellKnownReceivers: ["/hooks/"],
      onDelivery: ({ body }) => {
        receivedIds.push(String(body.eventId ?? ""));
        return new Response(null, { status: 200 });
      },
    });
    const t0 = 1_740_000_000_000;

    insertAccountEvent(sql, makeUpstreamEvent("github", "push", new Date(t0 - 120_000).toISOString()), {
      id: "evt_too_old",
      nowMs: t0 - 120_000,
    });
    insertAccountEvent(sql, makeUpstreamEvent("github", "push", new Date(t0 - 5_000).toISOString()), {
      id: "evt_recent",
      nowMs: t0 - 5_000,
    });

    // Subscribe with cursor: "seq:0" and maxAgeMs: 30_000 -> queues evt_recent, marks truncated: true
    const sub = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "upstream.event",
        arguments: { eventType: "push", server: "github" },
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        cursor: "seq:0",
        maxAgeMs: 30_000,
        ttlMs: 60_000,
      },
      nowMs: t0,
      fetchImpl,
    });
    expect(sub.truncated).toBe(true);
    expect(queryEarliestSep3415AlarmMs(sql)).toBe(t0);

    await processDueSep3415Deliveries({ sql, env: TEST_ENV, origin: TEST_ORIGIN, nowMs: t0, fetchImpl });
    expect(receivedIds).toEqual(["evt_recent"]);
    // Next alarm is now the finite TTL expiry at t0 + 60_000
    expect(queryEarliestSep3415AlarmMs(sql)).toBe(t0 + 60_000);

    // Unsubscribe with different principal fails with NotFound (-32023) { kind: "subscription" }
    await expectSep3415Error(
      handleSep3415Method({
        sql,
        env: TEST_ENV,
        principal: "other-principal",
        userId: TEST_USER,
        origin: TEST_ORIGIN,
        scopes: {},
        method: "events/unsubscribe",
        rpcParams: {
          name: "upstream.event",
          arguments: { server: "github", eventType: "push" },
          delivery: { url: TEST_CALLBACK },
        },
        nowMs: t0 + 1_000,
      }),
      SEP3415_ERR_NOT_FOUND,
      { kind: "subscription" },
    );

    // Unsubscribe by canonical key succeeds even with reversed argument keys
    const unsub = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/unsubscribe",
      rpcParams: {
        name: "upstream.event",
        arguments: { server: "github", eventType: "push" },
        delivery: { url: TEST_CALLBACK },
      },
      nowMs: t0 + 1_000,
    });
    expect(unsub).toEqual({ resultType: "complete" });

    // Second unsubscribe -> NotFound (-32023)
    await expectSep3415Error(
      handleSep3415Method({
        sql,
        env: TEST_ENV,
        principal: TEST_PRINCIPAL,
        userId: TEST_USER,
        origin: TEST_ORIGIN,
        scopes: {},
        method: "events/unsubscribe",
        rpcParams: {
          name: "upstream.event",
          arguments: { server: "github", eventType: "push" },
          delivery: { url: TEST_CALLBACK },
        },
        nowMs: t0 + 2_000,
      }),
      SEP3415_ERR_NOT_FOUND,
      { kind: "subscription" },
    );

    // Create a finite-TTL sub and verify processDueSep3415Deliveries expires it
    await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "workspace.changed",
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        ttlMs: 60_000,
      },
      nowMs: t0,
      fetchImpl,
    });
    const expSummary = await processDueSep3415Deliveries({
      sql,
      env: TEST_ENV,
      origin: TEST_ORIGIN,
      nowMs: t0 + 60_000,
      fetchImpl,
    });
    expect(expSummary.expiredSubscriptions).toBe(1);
    expect(queryEarliestSep3415AlarmMs(sql)).toBeNull();
  });

  it("handles internal HTTP RPC wrapper (/internal/mcp-events) for success and typed SEP-3415 errors", async () => {
    const sql = createRealSqliteSql();
    const { fetchImpl } = makeChallengeFetch({ wellKnownReceivers: ["/hooks/"] });

    const req = new Request(`${TEST_ORIGIN}${INTERNAL_MCP_EVENTS_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [MCP_EVENTS_PRINCIPAL_HEADER]: TEST_PRINCIPAL,
        [MCP_EVENTS_USER_ID_HEADER]: TEST_USER,
        [MCP_EVENTS_ORIGIN_HEADER]: TEST_ORIGIN,
        [MCP_EVENTS_ALLOWED_SERVERS_HEADER]: JSON.stringify(["github"]),
        [MCP_EVENTS_ALLOWED_SKILLS_HEADER]: JSON.stringify(["deploy"]),
        [MCP_EVENTS_ALLOWED_WORKSPACES_HEADER]: JSON.stringify(["main"]),
      },
      body: JSON.stringify({ method: "events/list", params: {} }),
    });
    const res = await handleInternalSep3415Request({ sql, env: TEST_ENV, request: req, fetchImpl });
    expect(res.status).toBe(200);
    const okBody: { ok: boolean; result?: { resultType: string; events: unknown[] } } = await res.json();
    expect(okBody.ok).toBe(true);
    expect(okBody.result?.resultType).toBe("complete");
    expect(okBody.result?.events.length).toBe(7);

    // Disallowed server returns structured { ok: false, code: -32024 }
    const forbiddenReq = new Request(`${TEST_ORIGIN}${INTERNAL_MCP_EVENTS_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [MCP_EVENTS_PRINCIPAL_HEADER]: TEST_PRINCIPAL,
        [MCP_EVENTS_USER_ID_HEADER]: TEST_USER,
        [MCP_EVENTS_ORIGIN_HEADER]: TEST_ORIGIN,
        [MCP_EVENTS_ALLOWED_SERVERS_HEADER]: JSON.stringify(["github"]),
      },
      body: JSON.stringify({
        method: "events/poll",
        params: { name: "upstream.event", arguments: { server: "stripe" }, cursor: null },
      }),
    });
    const errRes = await handleInternalSep3415Request({
      sql,
      env: TEST_ENV,
      request: forbiddenReq,
      fetchImpl,
    });
    const errBody: { ok: boolean; code: number; message: string } = await errRes.json();
    expect(errBody.ok).toBe(false);
    expect(errBody.code).toBe(SEP3415_ERR_FORBIDDEN);
  });

  it("carries _meta['io.modelcontextprotocol/display'] through upstream.event and attaches it to native mcpfs events", async () => {
    const sql = createRealSqliteSql();
    ensureSep3415EventsSchema(sql);
    const { fetchImpl, calls } = makeChallengeFetch({ wellKnownReceivers: ["/hooks/"] });
    const nowMs = Date.UTC(2026, 11, 23, 0, 30, 0);

    // Subscribe to upstream.event and server.changed
    await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/subscribe",
      rpcParams: {
        name: "upstream.event",
        arguments: { server: "clankmail" },
        delivery: { mode: "webhook", url: TEST_CALLBACK, secret: SECRET_A },
        cursor: null,
        ttlMs: null,
      },
      nowMs,
      fetchImpl,
    });

    const upstreamEv: AccountEvent = {
      type: "upstream.event",
      topic: "upstream",
      at: new Date(nowMs + 1000).toISOString(),
      server: "clankmail",
      subscriptionId: "sub_clank_1",
      eventType: "mail.received",
      deliveryId: "evt_mail_display_1",
      display: {
        title: "You got mail!",
        detail: "leo@clank.im",
        tone: "info",
        icon: "mail",
      },
      payload: { address: "leo@clank.im", count: 1 },
    };
    const recordedUp = insertAccountEvent(sql, upstreamEv, { nowMs: nowMs + 1000 });
    fanoutSep3415Event({
      sql,
      env: TEST_ENV,
      eventSeq: recordedUp.seq,
      eventId: recordedUp.id,
      event: upstreamEv,
      origin: TEST_ORIGIN,
      nowMs: nowMs + 1000,
      fetchImpl,
    });
    await processDueSep3415Deliveries({
      sql,
      env: TEST_ENV,
      origin: TEST_ORIGIN,
      nowMs: nowMs + 1000,
      fetchImpl,
    });

    const webhookCall = calls.find((c) => c.url === TEST_CALLBACK);
    expect(webhookCall).toBeDefined();
    const webhookBody = JSON.parse(webhookCall?.rawBody ?? "{}") as {
      _meta?: Record<string, unknown>;
    };
    expect(webhookBody._meta).toEqual({
      "io.modelcontextprotocol/display": {
        title: "You got mail!",
        detail: "leo@clank.im",
        tone: "info",
        icon: "mail",
      },
    });

    // Native server.changed event also attaches _meta["io.modelcontextprotocol/display"] on events/poll
    const syncedEv: AccountEvent = {
      type: "server.changed",
      topic: "servers",
      at: new Date(nowMs + 2000).toISOString(),
      server: "clankmail",
      effect: "synced",
    };
    insertAccountEvent(sql, syncedEv, { nowMs: nowMs + 2000 });
    const pollRes = await handleSep3415Method({
      sql,
      env: TEST_ENV,
      principal: TEST_PRINCIPAL,
      userId: TEST_USER,
      origin: TEST_ORIGIN,
      scopes: {},
      method: "events/poll",
      rpcParams: {
        name: "server.changed",
        arguments: {},
        cursor: "seq:0",
      },
      nowMs: nowMs + 2500,
      fetchImpl,
    });
    const polledEvents = (pollRes as { events?: Array<{ _meta?: Record<string, unknown> }> }).events ?? [];
    expect(polledEvents).toHaveLength(1);
    expect(polledEvents[0]?._meta).toEqual({
      "io.modelcontextprotocol/display": {
        title: "Tools synced",
        detail: "clankmail",
        tone: "info",
        icon: "bolt",
      },
    });
  });
});
