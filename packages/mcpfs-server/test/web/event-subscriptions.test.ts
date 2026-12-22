import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  computeTimestampedHmacSignature,
  DEFAULT_EVENT_SUBSCRIPTION_TOPICS,
  ensureEventSubscriptionsSchema,
  EVENT_DELIVERY_BACKOFF_MS,
  EVENT_RETENTION_MS,
  EVENT_SUB_ALLOWED_SERVERS_HEADER,
  EVENT_SUB_ALLOWED_SKILLS_HEADER,
  EVENT_SUB_ALLOWED_WORKSPACES_HEADER,
  EVENT_SUB_ORIGIN_HEADER,
  EVENT_SUB_USER_ID_HEADER,
  handleInternalEventSubscriptionsRequest,
  INTERNAL_EVENT_SUBS_PREFIX,
  INTERNAL_EVENTS_HISTORY_PATH,
  MAX_ACCOUNT_EVENTS_ROWS,
  MAX_EVENT_SUBSCRIPTIONS_PER_ACCOUNT,
  MAX_RETRY_AFTER_MS,
  processDueEventDeliveries,
  queryEarliestEventDeliveryAttempt,
  recordAndFanoutAccountEvent,
  validateEventCallbackUrl,
  verifyTimestampedHmacSignature,
  type CreatedEventSubscription,
  type EventHistoryEntryV1,
  type OutboundEventEnvelopeV1,
  type PublicEventSubscription,
} from "../../src/account/event-subscriptions.js";
import type { AccountEvent } from "../../src/account/mcp/ws-events-types.js";
import type { SqlExecLike } from "../../src/account/store.js";
import { isRecord } from "../../src/types.js";

const TEST_ENV = { MCPFS_MASTER_KEY: "test-master-key-for-event-subscriptions-v1" };
const TEST_ORIGIN = "https://alice.mcpfs.xyz";
const TEST_ACCOUNT = "alice";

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
  ensureEventSubscriptionsSchema(sql);
  return sql;
}

function makeInternalRequest(params: {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
}): Request {
  const headers = new Headers({
    [EVENT_SUB_USER_ID_HEADER]: TEST_ACCOUNT,
    [EVENT_SUB_ORIGIN_HEADER]: TEST_ORIGIN,
  });
  if (params.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  if (params.allowedServers !== undefined) {
    headers.set(EVENT_SUB_ALLOWED_SERVERS_HEADER, JSON.stringify(params.allowedServers));
  }
  if (params.allowedSkills !== undefined) {
    headers.set(EVENT_SUB_ALLOWED_SKILLS_HEADER, JSON.stringify(params.allowedSkills));
  }
  if (params.allowedWorkspaces !== undefined) {
    headers.set(EVENT_SUB_ALLOWED_WORKSPACES_HEADER, JSON.stringify(params.allowedWorkspaces));
  }
  return new Request(`${TEST_ORIGIN}${params.path}`, {
    method: params.method,
    headers,
    ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
  });
}

async function createSub(
  sql: SqlExecLike,
  body: Record<string, unknown>,
  options?: {
    readonly allowedServers?: readonly string[];
    readonly allowedSkills?: readonly string[];
    readonly allowedWorkspaces?: readonly string[];
    readonly allowLoopbackHttp?: boolean;
  },
): Promise<{ readonly status: number; readonly data: CreatedEventSubscription }> {
  const res = await handleInternalEventSubscriptionsRequest({
    sql,
    env: TEST_ENV,
    allowLoopbackHttp: options?.allowLoopbackHttp,
    request: makeInternalRequest({
      method: "POST",
      path: INTERNAL_EVENT_SUBS_PREFIX,
      body,
      allowedServers: options?.allowedServers,
      allowedSkills: options?.allowedSkills,
      allowedWorkspaces: options?.allowedWorkspaces,
    }),
  });
  const data: CreatedEventSubscription = await res.json();
  return { status: res.status, data };
}

function makeUpstreamEvent(overrides?: {
  readonly server?: string;
  readonly eventType?: string;
  readonly uri?: string;
  readonly at?: string;
}): AccountEvent {
  return {
    type: "upstream.event",
    topic: "upstream",
    at: overrides?.at ?? "2026-12-20T10:00:00.000Z",
    server: overrides?.server ?? "clankmail",
    subscriptionId: "wh_1",
    eventType: overrides?.eventType ?? "mail.received",
    ...(overrides?.uri !== undefined ? { uri: overrides.uri } : {}),
    payload: { seq: 1 },
  };
}

describe("Outbound event callback URL SSRF validation", () => {
  it("allows valid public HTTPS URLs", () => {
    const parsed = validateEventCallbackUrl("https://hooks.axo.dev/mcpfs/events?env=prod");
    expect(parsed.href).toBe("https://hooks.axo.dev/mcpfs/events?env=prod");
    expect(validateEventCallbackUrl("https://hooks.axo.dev:8443/hook").port).toBe("8443");
  });

  it("blocks insecure schemes, embedded credentials, loopback, private IPs, and local domains", () => {
    const blocked = [
      "http://hooks.axo.dev/events",
      "ftp://hooks.axo.dev/events",
      "https://user:pass@hooks.axo.dev/events",
      "https://localhost/events",
      "https://sub.localhost/events",
      "https://printer.local/events",
      "https://service.internal/events",
      "https://127.0.0.1/events",
      "https://127.255.0.1/events",
      "https://[::1]/events",
      "https://10.0.0.1/events",
      "https://172.16.5.4/events",
      "https://172.31.255.254/events",
      "https://192.168.1.50/events",
      "https://169.254.169.254/latest/meta-data",
      "https://[fc00::1]/events",
      "https://[fd12:3456::1]/events",
      "https://[fe80::1]/events",
      "https://0.0.0.0/events",
      "https://intranet/events",
      "http://127.0.0.1:8787/events",
      "http://localhost:8787/events",
    ];
    for (const url of blocked) {
      expect(() => validateEventCallbackUrl(url), `expected ${url} to be rejected`).toThrow();
    }
  });

  it("permits loopback HTTP only when allowLoopbackHttp is explicitly enabled", () => {
    expect(
      validateEventCallbackUrl("http://127.0.0.1:9999/hook", { allowLoopbackHttp: true }).href,
    ).toBe("http://127.0.0.1:9999/hook");
    expect(
      validateEventCallbackUrl("http://localhost:9999/hook", { allowLoopbackHttp: true }).href,
    ).toBe("http://localhost:9999/hook");

    expect(() =>
      validateEventCallbackUrl("http://hooks.axo.dev/hook", { allowLoopbackHttp: true }),
    ).toThrow();
    expect(() =>
      validateEventCallbackUrl("http://10.0.0.1/hook", { allowLoopbackHttp: true }),
    ).toThrow();
    expect(() =>
      validateEventCallbackUrl("https://169.254.169.254/hook", { allowLoopbackHttp: true }),
    ).toThrow();
  });
});

describe("Timestamped HMAC-SHA256 signing & verification", () => {
  it("signs and verifies timestamps within skew and rejects invalid signatures or replay drift", async () => {
    const secret = "whsec_0123456789abcdef0123456789abcdef";
    const ts = 1_766_200_000;
    const body = JSON.stringify({ version: 1, seq: 7 });
    const sig = await computeTimestampedHmacSignature(secret, ts, body);

    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(
      await verifyTimestampedHmacSignature({
        secret,
        timestampSec: ts,
        rawBody: body,
        signatureHeader: sig,
        nowSec: ts + 299,
      }),
    ).toBe(true);
    expect(
      await verifyTimestampedHmacSignature({
        secret,
        timestampSec: ts,
        rawBody: body,
        signatureHeader: sig.toUpperCase(),
        nowSec: ts - 300,
      }),
    ).toBe(true);

    // Beyond skew (default 300s)
    expect(
      await verifyTimestampedHmacSignature({
        secret,
        timestampSec: ts,
        rawBody: body,
        signatureHeader: sig,
        nowSec: ts + 301,
      }),
    ).toBe(false);
    expect(
      await verifyTimestampedHmacSignature({
        secret,
        timestampSec: ts,
        rawBody: body,
        signatureHeader: sig,
        nowSec: ts - 301,
      }),
    ).toBe(false);

    // Custom maxSkewSec
    expect(
      await verifyTimestampedHmacSignature({
        secret,
        timestampSec: ts,
        rawBody: body,
        signatureHeader: sig,
        nowSec: ts + 60,
        maxSkewSec: 30,
      }),
    ).toBe(false);

    // Tampered body, wrong timestamp, wrong secret, malformed header
    expect(
      await verifyTimestampedHmacSignature({
        secret,
        timestampSec: ts,
        rawBody: `${body} `,
        signatureHeader: sig,
        nowSec: ts,
      }),
    ).toBe(false);
    expect(
      await verifyTimestampedHmacSignature({
        secret,
        timestampSec: ts + 1,
        rawBody: body,
        signatureHeader: sig,
        nowSec: ts + 1,
      }),
    ).toBe(false);
    expect(
      await verifyTimestampedHmacSignature({
        secret: "whsec_wrong_secret_0123456789abcdef01",
        timestampSec: ts,
        rawBody: body,
        signatureHeader: sig,
        nowSec: ts,
      }),
    ).toBe(false);
    expect(
      await verifyTimestampedHmacSignature({
        secret,
        timestampSec: ts,
        rawBody: body,
        signatureHeader: null,
        nowSec: ts,
      }),
    ).toBe(false);
    expect(
      await verifyTimestampedHmacSignature({
        secret,
        timestampSec: ts,
        rawBody: body,
        signatureHeader: "sha256=not-hex",
        nowSec: ts,
      }),
    ).toBe(false);
  });
});

describe("Event subscription management endpoints", () => {
  it("supports create, encrypted secret storage, idempotent upsert by externalId, rotation, list, patch, delete, and max-32 limit", async () => {
    const sql = createRealSqliteSql();

    // Fresh create with defaults
    const createdRes = await createSub(sql, {
      callbackUrl: "https://hooks.axo.dev/events",
      externalId: "axo-cloud-primary",
      label: "Axo Cloud",
    });
    expect(createdRes.status).toBe(201);
    const created = createdRes.data;
    expect(created.id).toMatch(/^esub_[0-9a-f]{24}$/);
    expect(created.externalId).toBe("axo-cloud-primary");
    expect(created.topics).toEqual(DEFAULT_EVENT_SUBSCRIPTION_TOPICS);
    expect(created.active).toBe(true);
    expect(created.secret).toMatch(/^whsec_[0-9a-f]{48}$/);

    // Secret must be encrypted in SQLite
    const storedSecretRow = sql
      .exec<{ [key: string]: SqlStorageValue; secret_enc: string }>(
        "SELECT secret_enc FROM event_subscriptions WHERE id = ?",
        created.id,
      )
      .toArray()[0];
    expect(storedSecretRow?.secret_enc).toBeDefined();
    expect(storedSecretRow?.secret_enc).not.toContain(created.secret ?? "");

    // Idempotent upsert via externalId preserves id & secret (omits secret in 200 response)
    const upsertRes = await createSub(sql, {
      callbackUrl: "https://hooks.axo.dev/events/v2",
      externalId: "axo-cloud-primary",
      label: "Axo Cloud v2",
      topics: ["upstream", "elicitations"],
      filters: { servers: ["clankmail"] },
    });
    expect(upsertRes.status).toBe(200);
    expect(upsertRes.data.id).toBe(created.id);
    expect(upsertRes.data.callbackUrl).toBe("https://hooks.axo.dev/events/v2");
    expect(upsertRes.data.label).toBe("Axo Cloud v2");
    expect(upsertRes.data.topics).toEqual(["upstream", "elicitations"]);
    expect(upsertRes.data.filters).toEqual({ servers: ["clankmail"] });
    expect(upsertRes.data.secret).toBeUndefined();

    // Upsert with rotateSecret: true rotates secret and returns the new secret
    const rotatedRes = await createSub(sql, {
      callbackUrl: "https://hooks.axo.dev/events/v2",
      externalId: "axo-cloud-primary",
      rotateSecret: true,
    });
    expect(rotatedRes.status).toBe(200);
    expect(rotatedRes.data.id).toBe(created.id);
    expect(rotatedRes.data.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    expect(rotatedRes.data.secret).not.toBe(created.secret);

    // GET never returns secret
    const listRes = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({ method: "GET", path: INTERNAL_EVENT_SUBS_PREFIX }),
    });
    expect(listRes.status).toBe(200);
    const listBody: { subscriptions: PublicEventSubscription[] } = await listRes.json();
    expect(listBody.subscriptions).toHaveLength(1);
    expect("secret" in (listBody.subscriptions[0] ?? {})).toBe(false);

    // PATCH updates active & filters without returning secret unless rotated
    const patchRes = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({
        method: "PATCH",
        path: `${INTERNAL_EVENT_SUBS_PREFIX}/${created.id}`,
        body: { active: false, label: "Paused" },
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched: CreatedEventSubscription = await patchRes.json();
    expect(patched.active).toBe(false);
    expect(patched.label).toBe("Paused");
    expect(patched.secret).toBeUndefined();

    // PATCH with explicit secret returns it
    const explicitSecret = "whsec_custom_explicit_secret_0123456789abcdef";
    const patchSecretRes = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({
        method: "PATCH",
        path: `${INTERNAL_EVENT_SUBS_PREFIX}/${created.id}`,
        body: { secret: explicitSecret, active: true },
      }),
    });
    expect(patchSecretRes.status).toBe(200);
    const patchedSecret: CreatedEventSubscription = await patchSecretRes.json();
    expect(patchedSecret.secret).toBe(explicitSecret);

    // Short secret rejected with 400
    const shortSecretRes = await createSub(sql, {
      callbackUrl: "https://hooks.axo.dev/short",
      secret: "too-short",
    });
    expect(shortSecretRes.status).toBe(400);

    // Enforce max 32 subscriptions per account
    for (let i = 1; i < MAX_EVENT_SUBSCRIPTIONS_PER_ACCOUNT; i++) {
      const r = await createSub(sql, {
        callbackUrl: `https://hooks.axo.dev/sub-${i}`,
      });
      expect(r.status).toBe(201);
    }
    const overLimitRes = await createSub(sql, {
      callbackUrl: "https://hooks.axo.dev/sub-33",
    });
    expect(overLimitRes.status).toBe(400);

    // Upserting existing externalId still works at 32
    const upsertAtMax = await createSub(sql, {
      callbackUrl: "https://hooks.axo.dev/events/v3",
      externalId: "axo-cloud-primary",
    });
    expect(upsertAtMax.status).toBe(200);

    // DELETE removes subscription and its deliveries
    recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      event: makeUpstreamEvent(),
    });
    const delRes = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({
        method: "DELETE",
        path: `${INTERNAL_EVENT_SUBS_PREFIX}/${created.id}`,
      }),
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, id: created.id });

    const remainingDeliveries = sql
      .exec<{ [key: string]: SqlStorageValue; count: number }>(
        "SELECT COUNT(*) AS count FROM event_deliveries WHERE subscription_id = ?",
        created.id,
      )
      .toArray()[0];
    expect(remainingDeliveries?.count).toBe(0);
  });

  it("enforces token scopes on filters.servers, list visibility, and upsert/patch/delete access", async () => {
    const sql = createRealSqliteSql();

    // Unscoped admin creates a subscription
    const adminSub = await createSub(sql, {
      callbackUrl: "https://hooks.axo.dev/admin",
      externalId: "admin-ext",
    });
    expect(adminSub.status).toBe(201);

    // Scoped token requesting unauthorized server in filters.servers gets 403
    const forbiddenFilter = await createSub(
      sql,
      {
        callbackUrl: "https://hooks.axo.dev/scoped",
        filters: { servers: ["clankmail"] },
      },
      { allowedServers: ["axo"] },
    );
    expect(forbiddenFilter.status).toBe(403);

    // Scoped token cannot upsert admin's externalId
    const forbiddenUpsert = await createSub(
      sql,
      {
        callbackUrl: "https://hooks.axo.dev/hijack",
        externalId: "admin-ext",
      },
      { allowedServers: ["axo"] },
    );
    expect(forbiddenUpsert.status).toBe(403);

    // Scoped token creates its own subscription for allowed server
    const scopedSub = await createSub(
      sql,
      {
        callbackUrl: "https://hooks.axo.dev/axo-only",
        filters: { servers: ["axo"] },
      },
      { allowedServers: ["axo"] },
    );
    expect(scopedSub.status).toBe(201);

    // Scoped token GET only sees its own subscription, not admin's
    const scopedListRes = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({
        method: "GET",
        path: INTERNAL_EVENT_SUBS_PREFIX,
        allowedServers: ["axo"],
      }),
    });
    const scopedList: { subscriptions: PublicEventSubscription[] } = await scopedListRes.json();
    expect(scopedList.subscriptions.map((s) => s.id)).toEqual([scopedSub.data.id]);

    // Scoped token cannot PATCH or DELETE admin's subscription
    const forbiddenPatch = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({
        method: "PATCH",
        path: `${INTERNAL_EVENT_SUBS_PREFIX}/${adminSub.data.id}`,
        body: { active: false },
        allowedServers: ["axo"],
      }),
    });
    expect(forbiddenPatch.status).toBe(403);

    const forbiddenDelete = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({
        method: "DELETE",
        path: `${INTERNAL_EVENT_SUBS_PREFIX}/${adminSub.data.id}`,
        allowedServers: ["axo"],
      }),
    });
    expect(forbiddenDelete.status).toBe(403);
  });
});

describe("Event fanout, filters, scope enforcement, signed delivery, retries, and history replay", () => {
  it("delivers signed V1 envelopes via waitUntil, verifies headers/HMAC, and enforces filters & token scopes", async () => {
    const sql = createRealSqliteSql();

    const subA = await createSub(
      sql,
      {
        callbackUrl: "https://hooks.axo.dev/a",
        topics: ["upstream", "resources", "sessions"],
        filters: {
          servers: ["clankmail"],
          eventTypes: ["mail.received"],
          uriPrefixes: ["clankmail://mailboxes/leo@clank.im/"],
        },
      },
      {
        allowedServers: ["clankmail"],
        allowedSkills: ["my-skill"],
        allowedWorkspaces: ["ws-main"],
      },
    );
    const subB = await createSub(
      sql,
      {
        callbackUrl: "https://hooks.axo.dev/b",
        topics: ["upstream", "resources", "sessions"],
      },
      { allowedServers: ["axo"], allowedSkills: ["other-skill"], allowedWorkspaces: ["ws-other"] },
    );
    const secretA = subA.data.secret ?? "";

    const captured: Array<{
      readonly url: string;
      readonly headers: Headers;
      readonly rawBody: string;
    }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      captured.push({
        url,
        headers: new Headers(init?.headers),
        rawBody: typeof init?.body === "string" ? init.body : "",
      });
      return new Response("ok", { status: 200 });
    };

    const pendingPromises: Promise<unknown>[] = [];
    const scheduledAlarms: Array<number | null> = [];
    const nowMs = 1_766_200_000_000;

    // Matching upstream event -> should deliver ONLY to subA
    const rec1 = recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs,
      fetchImpl: fakeFetch,
      waitUntil: (p) => {
        pendingPromises.push(p);
      },
      scheduleNextAlarm: (at) => {
        scheduledAlarms.push(at);
      },
      event: makeUpstreamEvent({
        server: "clankmail",
        eventType: "mail.received",
        uri: "clankmail://mailboxes/leo@clank.im/inbox",
      }),
    });
    expect(rec1.queuedDeliveries).toBe(1);
    expect(rec1.id).toMatch(/^evt_/);
    await Promise.all(pendingPromises.splice(0));

    expect(captured).toHaveLength(1);
    const first = captured[0];
    expect(first?.url).toBe("https://hooks.axo.dev/a");
    expect(first?.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(first?.headers.get("x-mcpfs-event-id")).toBe(rec1.id);
    expect(first?.headers.get("x-mcpfs-seq")).toBe(String(rec1.seq));
    expect(first?.headers.get("x-mcpfs-timestamp")).toBe(String(Math.floor(nowMs / 1000)));
    expect(first?.headers.get("x-mcpfs-subscription-id")).toBe(subA.data.id);
    expect(first?.headers.get("x-mcpfs-delivery-attempt")).toBe("1");

    const verified = await verifyTimestampedHmacSignature({
      secret: secretA,
      timestampSec: Number(first?.headers.get("x-mcpfs-timestamp")),
      rawBody: first?.rawBody ?? "",
      signatureHeader: first?.headers.get("x-mcpfs-signature") ?? null,
      nowSec: Math.floor(nowMs / 1000),
    });
    expect(verified).toBe(true);

    const envelope: OutboundEventEnvelopeV1 = JSON.parse(first?.rawBody ?? "{}");
    expect(envelope.version).toBe(1);
    expect(envelope.id).toBe(rec1.id);
    expect(envelope.seq).toBe(rec1.seq);
    expect(envelope.accountId).toBe(TEST_ACCOUNT);
    expect(envelope.subscriptionId).toBe(subA.data.id);
    expect(envelope.topic).toBe("upstream");
    expect(envelope.type).toBe("upstream.event");
    expect(envelope.server).toBe("clankmail");
    expect(envelope.eventType).toBe("mail.received");
    expect(envelope.resourceUri).toBe("clankmail://mailboxes/leo@clank.im/inbox");

    // Successful delivery cleared delivery row and updated last_delivered_seq
    expect(queryEarliestEventDeliveryAttempt(sql)).toBeNull();
    expect(scheduledAlarms).toEqual([null]);
    const listAfterRes = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({ method: "GET", path: INTERNAL_EVENT_SUBS_PREFIX }),
    });
    const listAfter: { subscriptions: PublicEventSubscription[] } = await listAfterRes.json();
    const updatedA = listAfter.subscriptions.find((s) => s.id === subA.data.id);
    expect(updatedA?.lastDeliveredSeq).toBe(rec1.seq);
    expect(updatedA?.lastError).toBeUndefined();

    // Non-matching URI prefix -> 0 deliveries
    const rec2 = recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: nowMs + 1000,
      event: makeUpstreamEvent({
        server: "clankmail",
        eventType: "mail.received",
        uri: "clankmail://mailboxes/other@clank.im/inbox",
      }),
    });
    expect(rec2.queuedDeliveries).toBe(0);

    // Scoped subscriptions NEVER receive admin 'sessions' events even if subscribed to topic
    const recSession = recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: nowMs + 2000,
      event: {
        type: "session.changed",
        topic: "sessions",
        at: "2026-12-20T10:00:02.000Z",
        deviceId: "dev-1",
        effect: "created",
      },
    });
    expect(recSession.queuedDeliveries).toBe(0);

    // Skill resource event only matches subB when skill is in subB's allowedSkills
    const recSkill = recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: nowMs + 3000,
      event: {
        type: "resource.changed",
        topic: "resources",
        at: "2026-12-20T10:00:03.000Z",
        scope: "skills",
        path: "other-skill/SKILL.md",
        uri: "file:///skills/other-skill/SKILL.md",
        effect: "updated",
      },
    });
    expect(recSkill.queuedDeliveries).toBe(1);
    const queuedSub = sql
      .exec<{ [key: string]: SqlStorageValue; subscription_id: string }>(
        "SELECT subscription_id FROM event_deliveries WHERE event_seq = ?",
        recSkill.seq,
      )
      .toArray()[0];
    expect(queuedSub?.subscription_id).toBe(subB.data.id);
  });

  it("handles retry backoff, Retry-After capping, 5-attempt dead-lettering, 410 auto-delete, 4xx dead-letter, and dead-letter retention", async () => {
    const sql = createRealSqliteSql();
    const baseMs = 1_766_200_000_000;

    // 1. 5xx retries -> backoff schedule -> dead_letter on attempt 5
    const sub5xx = await createSub(sql, {
      callbackUrl: "https://hooks.axo.dev/flaky",
      topics: ["upstream"],
    });
    recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: baseMs,
      event: makeUpstreamEvent(),
    });

    const fail503: typeof fetch = async () => new Response("unavailable", { status: 503 });
    let clock = baseMs;
    const expectedDelays = EVENT_DELIVERY_BACKOFF_MS.slice(0, 4);
    for (let i = 0; i < 4; i++) {
      const alarms: Array<number | null> = [];
      const summary = await processDueEventDeliveries({
        sql,
        env: TEST_ENV,
        accountId: TEST_ACCOUNT,
        origin: TEST_ORIGIN,
        nowMs: clock,
        fetchImpl: fail503,
        scheduleNextAlarm: (at) => {
          alarms.push(at);
        },
      });
      expect(summary.retried).toBe(1);
      expect(summary.deadLettered).toBe(0);
      const expectedNext = clock + (expectedDelays[i] ?? 0);
      expect(queryEarliestEventDeliveryAttempt(sql)).toBe(expectedNext);
      expect(alarms).toEqual([expectedNext]);
      clock = expectedNext;
    }

    // 5th attempt fails -> dead_letter
    const fifthSummary = await processDueEventDeliveries({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: clock,
      fetchImpl: async () => {
        throw new Error("ECONNRESET");
      },
    });
    expect(fifthSummary.deadLettered).toBe(1);
    expect(queryEarliestEventDeliveryAttempt(sql)).toBeNull();
    const deadRow = sql
      .exec<{ [key: string]: SqlStorageValue; status: string; attempts: number; last_error: string | null }>(
        "SELECT status, attempts, last_error FROM event_deliveries WHERE subscription_id = ?",
        sub5xx.data.id,
      )
      .toArray()[0];
    expect(deadRow?.status).toBe("dead_letter");
    expect(deadRow?.attempts).toBe(5);
    expect(deadRow?.last_error).toContain("ECONNRESET");

    // 2. 429 with numeric Retry-After (both normal and > max cap)
    const sub429 = await createSub(sql, {
      callbackUrl: "https://hooks.axo.dev/rate-limited",
      topics: ["servers"],
    });
    recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: clock,
      event: {
        type: "server.changed",
        topic: "servers",
        at: new Date(clock).toISOString(),
        server: "axo",
        effect: "synced",
      },
    });
    await processDueEventDeliveries({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: clock,
      fetchImpl: async () =>
        new Response("slow down", { status: 429, headers: { "Retry-After": "99999" } }),
    });
    expect(queryEarliestEventDeliveryAttempt(sql)).toBe(clock + MAX_RETRY_AFTER_MS);
    sql.exec("DELETE FROM event_deliveries WHERE subscription_id = ?", sub429.data.id);
    sql.exec("DELETE FROM event_subscriptions WHERE id = ?", sub429.data.id);

    // 3. 410 Gone immediately deletes subscription and all its queued deliveries
    const sub410 = await createSub(sql, {
      callbackUrl: "https://hooks.axo.dev/gone",
      topics: ["servers"],
    });
    recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: clock,
      event: {
        type: "server.changed",
        topic: "servers",
        at: new Date(clock).toISOString(),
        server: "axo",
        effect: "upserted",
      },
    });
    recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: clock + 1,
      event: {
        type: "server.changed",
        topic: "servers",
        at: new Date(clock + 1).toISOString(),
        server: "axo",
        effect: "synced",
      },
    });
    let fetchCallsFor410 = 0;
    const summary410 = await processDueEventDeliveries({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: clock + 10,
      fetchImpl: async () => {
        fetchCallsFor410++;
        return new Response("gone", { status: 410 });
      },
    });
    expect(summary410.deletedSubscriptions).toBe(1);
    expect(fetchCallsFor410).toBe(1);
    const sub410Rows = sql
      .exec("SELECT id FROM event_subscriptions WHERE id = ?", sub410.data.id)
      .toArray();
    expect(sub410Rows).toHaveLength(0);
    const sub410Deliveries = sql
      .exec("SELECT id FROM event_deliveries WHERE subscription_id = ?", sub410.data.id)
      .toArray();
    expect(sub410Deliveries).toHaveLength(0);

    // 4. Other 4xx (e.g. 400) immediately marks dead_letter
    const sub400 = await createSub(sql, {
      callbackUrl: "https://hooks.axo.dev/bad-request",
      topics: ["workspaces"],
    });
    recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: clock + 20,
      event: {
        type: "workspace.changed",
        topic: "workspaces",
        at: new Date(clock + 20).toISOString(),
        workspace: "main",
        effect: "created",
      },
    });
    const summary400 = await processDueEventDeliveries({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: clock + 20,
      fetchImpl: async () => new Response("bad", { status: 400 }),
    });
    expect(summary400.deadLettered).toBe(1);
    const row400 = sql
      .exec<{ [key: string]: SqlStorageValue; status: string; attempts: number; last_status: number | null }>(
        "SELECT status, attempts, last_status FROM event_deliveries WHERE subscription_id = ?",
        sub400.data.id,
      )
      .toArray()[0];
    expect(row400?.status).toBe("dead_letter");
    expect(row400?.attempts).toBe(1);
    expect(row400?.last_status).toBe(400);

    // 5. Dead-letter rows older than 7 days are pruned during delivery pass
    await processDueEventDeliveries({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: clock + EVENT_RETENTION_MS + 10_000,
      fetchImpl: async () => new Response("ok", { status: 200 }),
    });
    const remainingDead = sql
      .exec<{ [key: string]: SqlStorageValue; count: number }>(
        "SELECT COUNT(*) AS count FROM event_deliveries WHERE status = 'dead_letter'",
      )
      .toArray()[0];
    expect(remainingDead?.count).toBe(0);
  });

  it("replays events via /internal/events-history with cursor pagination, topic filters, token scopes, and prunes retention/cap", async () => {
    const sql = createRealSqliteSql();
    const baseMs = 1_766_200_000_000;

    // Seed an old event (>7 days old) that should be pruned on next record
    recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: baseMs - EVENT_RETENTION_MS - 5_000,
      event: makeUpstreamEvent({ server: "clankmail", eventType: "old.event" }),
    });

    const e1 = recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: baseMs,
      event: makeUpstreamEvent({ server: "clankmail", eventType: "mail.1" }),
    });
    const e2 = recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: baseMs + 1000,
      event: makeUpstreamEvent({ server: "axo", eventType: "axo.1" }),
    });
    const e3 = recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: baseMs + 2000,
      event: {
        type: "session.changed",
        topic: "sessions",
        at: new Date(baseMs + 2000).toISOString(),
        deviceId: "dev-1",
        effect: "created",
      },
    });
    const e4 = recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: baseMs + 3000,
      event: makeUpstreamEvent({ server: "clankmail", eventType: "mail.2" }),
    });

    // Old event was pruned
    const allCount = sql
      .exec<{ [key: string]: SqlStorageValue; count: number }>(
        "SELECT COUNT(*) AS count FROM account_events",
      )
      .toArray()[0];
    expect(allCount?.count).toBe(4);

    // Unscoped replay with limit=2 paginates cleanly
    const page1Res = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({
        method: "GET",
        path: `${INTERNAL_EVENTS_HISTORY_PATH}?afterSeq=0&limit=2`,
      }),
    });
    expect(page1Res.status).toBe(200);
    const page1: { events: EventHistoryEntryV1[]; lastSeq: number; hasMore: boolean } =
      await page1Res.json();
    expect(page1.events.map((e) => e.seq)).toEqual([e1.seq, e2.seq]);
    expect(page1.lastSeq).toBe(e2.seq);
    expect(page1.hasMore).toBe(true);
    expect("subscriptionId" in (page1.events[0] ?? {})).toBe(false);

    const page2Res = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({
        method: "GET",
        path: `${INTERNAL_EVENTS_HISTORY_PATH}?afterSeq=${page1.lastSeq}&limit=2`,
      }),
    });
    const page2: { events: EventHistoryEntryV1[]; lastSeq: number; hasMore: boolean } =
      await page2Res.json();
    expect(page2.events.map((e) => e.seq)).toEqual([e3.seq, e4.seq]);
    expect(page2.lastSeq).toBe(e4.seq);
    expect(page2.hasMore).toBe(false);

    // Scoped caller only sees events for allowedServers (never axo or sessions!)
    const scopedRes = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({
        method: "GET",
        path: `${INTERNAL_EVENTS_HISTORY_PATH}?afterSeq=0&limit=10`,
        allowedServers: ["clankmail"],
      }),
    });
    const scoped: { events: EventHistoryEntryV1[]; lastSeq: number; hasMore: boolean } =
      await scopedRes.json();
    expect(scoped.events.map((e) => e.seq)).toEqual([e1.seq, e4.seq]);
    expect(scoped.lastSeq).toBe(e4.seq);
    expect(scoped.hasMore).toBe(false);

    // Topic filter + unknown topic rejected with 400
    const badTopicRes = await handleInternalEventSubscriptionsRequest({
      sql,
      env: TEST_ENV,
      request: makeInternalRequest({
        method: "GET",
        path: `${INTERNAL_EVENTS_HISTORY_PATH}?topics=nonexistent`,
      }),
    });
    expect(badTopicRes.status).toBe(400);

    // Verify 1,000-row cap pruning
    for (let i = 0; i < MAX_ACCOUNT_EVENTS_ROWS + 5; i++) {
      sql.exec(
        `INSERT INTO account_events (
           id, topic, event_type, server_name, resource_uri, occurred_at, occurred_at_ms, event_json
         ) VALUES (?, 'servers', 'server.changed', 'axo', NULL, ?, ?, ?)`,
        `evt_bulk_${i}`,
        new Date(baseMs + 4000 + i).toISOString(),
        baseMs + 4000 + i,
        JSON.stringify({
          type: "server.changed",
          topic: "servers",
          at: new Date(baseMs + 4000 + i).toISOString(),
          server: "axo",
          effect: "synced",
        }),
      );
    }
    recordAndFanoutAccountEvent({
      sql,
      env: TEST_ENV,
      accountId: TEST_ACCOUNT,
      origin: TEST_ORIGIN,
      nowMs: baseMs + 10_000,
      event: makeUpstreamEvent({ server: "axo", eventType: "final" }),
    });
    const cappedCount = sql
      .exec<{ [key: string]: SqlStorageValue; count: number }>(
        "SELECT COUNT(*) AS count FROM account_events",
      )
      .toArray()[0];
    expect(cappedCount?.count).toBe(MAX_ACCOUNT_EVENTS_ROWS);
  });
});
