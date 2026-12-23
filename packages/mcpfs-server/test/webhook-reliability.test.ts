import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createIncomingWebhookSource,
  INCOMING_WEBHOOK_DEDUP_RETENTION_MS,
  MAX_INCOMING_WEBHOOK_DELIVERIES,
  publishIncomingWebhook,
  revokeIncomingWebhookSource,
  type IncomingWebhookStorage,
} from "../src/account/incoming-webhook-store.js";
import {
  EVENT_DELIVERY_BACKOFF_MS,
  EVENT_RETENTION_MS,
  MAX_ACCOUNT_EVENTS_ROWS,
  handleInternalEventSubscriptionsRequest,
  processDueEventDeliveries,
  queryEarliestEventDeliveryAttempt,
} from "../src/account/event-subscriptions.js";
import { handleSep3415Method, processDueSep3415Deliveries, signStandardWebhook } from "../src/account/sep3415-events.js";
import { handleInternalIncomingWebhookRequest } from "../src/account/incoming-webhooks.js";
import type { SqlExecLike } from "../src/account/store.js";

const ACCOUNT = {
  userId: "offline-reliability",
  origin: "https://offline-reliability.mcpfs.test",
  env: { MCPFS_MASTER_KEY: "offline-reliability-fixture-master-key" },
};
const START = Date.UTC(2026, 11, 23);
const CALLBACK = "https://receiver.example/hooks/events";

// Real file-backed SQLite: only the DO SQL cursor/transaction interface is adapted.
// Faults occur AFTER a selected SQL statement ran, so rollback must undo its writes.
class DurableSqlite implements IncomingWebhookStorage {
  readonly dir = mkdtempSync(join(tmpdir(), "mcpfs-webhook-reliability-"));
  private db = new DatabaseSync(join(this.dir, "account.sqlite"));
  failAfter: RegExp | undefined;
  readonly writes: string[] = [];
  readonly sql: SqlExecLike = {
    exec: <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) => {
      const stmt = this.db.prepare(query);
      const rows = stmt.all(...bindings as SQLInputValue[]) as T[];
      if (/^\s*(INSERT|UPDATE|DELETE)/i.test(query)) this.writes.push(query.trim());
      if (this.failAfter?.test(query)) {
        this.failAfter = undefined;
        throw new Error("simulated storage interruption");
      }
      return { toArray: () => rows };
    },
  };
  transactionSync<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  reopen(): void {
    this.db.close();
    this.db = new DatabaseSync(join(this.dir, "account.sqlite"));
  }
  rows(query: string) { return this.sql.exec(query).toArray(); }
  count(table: string): number { return Number(this.rows(`SELECT COUNT(*) AS n FROM ${table}`)[0]?.n); }
  dispose(): void {
    this.db.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const stores: DurableSqlite[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.dispose();
});

async function fixture() {
  const storage = new DurableSqlite();
  stores.push(storage);
  const source = await createIncomingWebhookSource({ ...ACCOUNT, storage, name: "orders" });
  const subResponse = await handleInternalEventSubscriptionsRequest({
    sql: storage.sql, env: ACCOUNT.env,
    request: new Request(`${ACCOUNT.origin}/internal/event-subscriptions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Mcpfs-EventSub-User-Id": ACCOUNT.userId,
        "X-Mcpfs-EventSub-Origin": ACCOUNT.origin,
      },
      body: JSON.stringify({ callbackUrl: CALLBACK, topics: ["upstream"] }),
    }),
  });
  expect(subResponse.status).toBe(201);
  const subscription = await subResponse.json() as { id: string };
  await handleSep3415Method({
    ...ACCOUNT, sql: storage.sql, principal: "offline-device", scopes: {}, nowMs: START,
    method: "events/subscribe",
    rpcParams: {
      name: "upstream.event", arguments: { server: source.server }, ttlMs: null,
      delivery: { mode: "webhook", url: CALLBACK, secret: `whsec_${Buffer.alloc(32, 1).toString("base64")}` },
    },
    // Endpoint discovery only, never actual network traffic.
    fetchImpl: async () => Response.json({ receivers: ["/hooks/"] }),
  });
  const publish = (deliveryId: string, nowMs = START, id = source.id) => publishIncomingWebhook({
    ...ACCOUNT, storage, id, nowMs,
    delivery: { deliveryId, eventType: "order.created", bodyBytes: 42 },
  });
  const pump = (nowMs: number, fetchImpl: typeof fetch, maxBatch = 25) => processDueEventDeliveries({
    ...ACCOUNT, accountId: ACCOUNT.userId, sql: storage.sql, nowMs, fetchImpl, maxBatch,
  });
  return { storage, source, subscription, publish, pump };
}

function expectAtomicCounts(storage: DurableSqlite, n: number) {
  for (const table of ["incoming_webhook_deliveries", "account_events", "event_deliveries", "mcp_event_deliveries"]) {
    expect(storage.count(table), table).toBe(n);
  }
}

describe("incoming webhook real SQLite durability and queue atomicity", () => {
  it("reopens after committed acceptance/lost response and replays the same event ID without refanout", async () => {
    const { storage, publish } = await fixture();
    const first = publish("delivery-1");
    expect(first.duplicate).toBe(false);
    expectAtomicCounts(storage, 1);
    storage.reopen(); // accepted, but caller never observed the response
    expect(publish("delivery-1")).toEqual({ duplicate: true, eventId: first.eventId });
    expectAtomicCounts(storage, 1);
  });

  it.each([
    /INSERT INTO account_events/,
    /INSERT INTO event_deliveries/,
    /INSERT INTO mcp_event_deliveries/,
    /INSERT INTO incoming_webhook_deliveries/,
  ])("rolls back BOTH queues, history and dedup after %s, then safely retries", async (boundary) => {
    const { storage, publish } = await fixture();
    storage.failAfter = boundary;
    expect(() => publish("interrupted")).toThrow("simulated storage interruption");
    storage.reopen();
    expectAtomicCounts(storage, 0);
    expect(publish("interrupted").duplicate).toBe(false);
    expectAtomicCounts(storage, 1);
    expect(publish("interrupted").duplicate).toBe(true);
  });

  it("scopes delivery identity to its source and retains it across revoke/reopen", async () => {
    const { storage, source, publish } = await fixture();
    const other = await createIncomingWebhookSource({ ...ACCOUNT, storage, name: "inventory" });
    const first = publish("shared-id");
    const second = publish("shared-id", START, other.id);
    expect(second.eventId).not.toBe(first.eventId);
    expect(publish("shared-id", START, other.id).eventId).toBe(second.eventId);
    revokeIncomingWebhookSource(storage.sql, source.id);
    storage.reopen();
    expect(() => publish("shared-id")).toThrow("Unknown incoming webhook source");
    expect(storage.count("incoming_webhook_deliveries")).toBe(2);
    expect(storage.count("account_events")).toBe(2);
    expect(storage.count("event_deliveries")).toBe(2);
    // SEP subscription intentionally matches only the first source.
    expect(storage.count("mcp_event_deliveries")).toBe(1);
    await expect(createIncomingWebhookSource({ ...ACCOUNT, storage, name: "orders" })).rejects.toMatchObject({ status: 409 });
  });

  it("deduplicates until the exact retention boundary, then admits a fresh occurrence", async () => {
    const { storage, publish } = await fixture();
    const first = publish("expiry");
    expect(publish("expiry", START + INCOMING_WEBHOOK_DEDUP_RETENTION_MS - 1).eventId).toBe(first.eventId);
    storage.reopen();
    const next = publish("expiry", START + INCOMING_WEBHOOK_DEDUP_RETENTION_MS);
    expect(next.duplicate).toBe(false);
    expect(next.eventId).not.toBe(first.eventId);
    expect(storage.count("incoming_webhook_deliveries")).toBe(1);
    expect(storage.count("account_events")).toBe(2);
  });

  it("never evicts a live dedup key when capacity is exhausted; duplicates still succeed", async () => {
    const { storage, source, publish } = await fixture();
    const first = publish("original");
    // Fill only the capacity boundary; these rows represent already accepted deliveries.
    storage.transactionSync(() => {
      for (let i = 1; i < MAX_INCOMING_WEBHOOK_DELIVERIES; i++) storage.sql.exec(
        "INSERT INTO incoming_webhook_deliveries VALUES (?, ?, ?, ?)", source.id, `fill-${i}`, START, `old-event-${i}`,
      );
    });
    expect(() => publish("overflow")).toThrow("Incoming webhook retry capacity reached");
    storage.reopen();
    expect(publish("original")).toEqual({ duplicate: true, eventId: first.eventId });
    expect(storage.count("incoming_webhook_deliveries")).toBe(MAX_INCOMING_WEBHOOK_DELIVERIES);
    expect(storage.count("account_events")).toBe(1);
  });
});

describe("incoming handler acknowledgement repair and replay", () => {
  it("repairs a failed alarm schedule on duplicate delivery after commit/reopen", async () => {
    const { storage, source } = await fixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    const body = JSON.stringify({ type: "order.created" });
    const signature = await signStandardWebhook([source.webhookSecret], "schedule-repair", START / 1000, body);
    let schedules = 0;
    const deliver = () => handleInternalIncomingWebhookRequest({
      storage, env: ACCOUNT.env,
      ctx: { getWebSockets: () => [], acceptWebSocket: () => {} },
      request: new Request(`${ACCOUNT.origin}/internal/incoming-webhooks/deliver/${source.id}`, {
        method: "POST", body,
        headers: {
          "Content-Type": "application/json",
          "X-Mcpfs-Incoming-User-Id": ACCOUNT.userId,
          "X-Mcpfs-Incoming-Origin": ACCOUNT.origin,
          "webhook-id": "schedule-repair", "webhook-timestamp": String(START / 1000),
          "webhook-signature": signature,
        },
      }),
      scheduleNextAlarm: async () => { if (++schedules === 1) throw new Error("alarm unavailable"); },
    });
    expect((await deliver()).status).toBe(500);
    expectAtomicCounts(storage, 1); // failure is after commit, not an unaccepted delivery
    const eventId = storage.rows("SELECT event_id FROM incoming_webhook_deliveries")[0]?.event_id;
    storage.reopen();
    const retried = await deliver();
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ ok: true, duplicate: true, eventId });
    expect(schedules).toBe(2);
    expectAtomicCounts(storage, 1);
  });

  it("cursor replay paginates the same durable occurrences after duplicates and reopen", async () => {
    const { storage, source, publish } = await fixture();
    const ids = [publish("one").eventId, publish("two").eventId, publish("three").eventId];
    publish("two");
    storage.reopen();
    const poll = (cursor: string) => handleSep3415Method({
      ...ACCOUNT, sql: storage.sql, principal: "offline-device", scopes: {}, nowMs: START,
      method: "events/poll",
      rpcParams: { name: "upstream.event", arguments: { server: source.server }, cursor, maxEvents: 2 },
    });
    const first = await poll("seq:0");
    expect(first).toMatchObject({ cursor: "seq:2", hasMore: true, truncated: false });
    expect((first.events as { eventId: string }[]).map((event) => event.eventId)).toEqual(ids.slice(0, 2));
    storage.reopen();
    const second = await poll(String(first.cursor));
    expect(second).toMatchObject({ cursor: "seq:3", hasMore: false, truncated: false });
    expect((second.events as { eventId: string }[]).map((event) => event.eventId)).toEqual(ids.slice(2));
    expect((await poll(String(second.cursor))).events).toEqual([]);
  });
});

// Replay: pnpm --dir packages/mcpfs-server exec vitest run test/webhook-reliability.test.ts -t 'seed=...'
// Fixed seeds and command prefix guarantee nonzero operation coverage, independently of RNG luck.
const REPLAY_SEEDS = [1, 17, 3415, 0x5eed, 0xc0ffee, 0xdecafbad];
describe("seeded production-code reliability schedules", () => {
  it.each(REPLAY_SEEDS)("seed=%i (128 commands, real SQLite observations after every command)", async (seed) => {
    const { storage, publish, pump } = await fixture();
    let randomState = seed >>> 0;
    const random = () => {
      randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
      return randomState;
    };
    const accepted = new Map<string, string>();
    const acknowledged = new Set<string>();
    const coverage = new Set<number>();
    let now = START;
    for (let step = 0; step < 128; step++) {
      const command = step < 7 ? step : random() % 7;
      coverage.add(command);
      const key = `delivery-${random() % 24}`;
      if (command === 0 || command === 1) {
        const prior = accepted.get(key);
        const result = publish(key, now);
        expect(result.duplicate, `seed=${seed} step=${step}`).toBe(prior !== undefined);
        if (prior) expect(result.eventId).toBe(prior);
        else accepted.set(key, result.eventId);
        // Explicit duplicate, not just a probabilistic key collision.
        expect(publish(key, now)).toEqual({ duplicate: true, eventId: result.eventId });
      } else if (command === 2) {
        const before = storage.rows("SELECT * FROM event_deliveries ORDER BY id");
        storage.reopen();
        expect(storage.rows("SELECT * FROM event_deliveries ORDER BY id")).toEqual(before);
      } else if (command === 3) {
        storage.failAfter = /INSERT INTO incoming_webhook_deliveries/;
        expect(() => publish(`fault-${step}`, now)).toThrow("simulated storage interruption");
        storage.reopen();
      } else if (command === 4) {
        await pump(now, async () => { throw new Error("lost receiver acknowledgement"); }, 3);
      } else if (command === 5) {
        await pump(now, async (_url, init) => {
          acknowledged.add((JSON.parse(String(init?.body)) as { id: string }).id);
          return new Response(null, { status: 204 });
        }, 3);
      } else {
        now += 31_000;
      }
      const stored = storage.rows("SELECT delivery_id, event_id FROM incoming_webhook_deliveries");
      expect(new Map(stored.map((row) => [row.delivery_id, row.event_id]))).toEqual(accepted);
      expect(storage.count("account_events")).toBe(accepted.size);
      expect(storage.count("mcp_event_deliveries")).toBe(accepted.size);
      const queueIds = storage.rows("SELECT event_id FROM event_deliveries").map((row) => String(row.event_id));
      expect(new Set(queueIds).size).toBe(queueIds.length);
      expect(new Set([...queueIds, ...acknowledged])).toEqual(new Set(accepted.values()));
      expect(queueIds.every((id) => !acknowledged.has(id))).toBe(true);
    }
    expect([...coverage].sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(accepted.size).toBeGreaterThan(0);
  });
});

describe("queued payload upgrade, ownership and unrecoverable diagnostics", () => {
  it("mixed-age 1001-row pruning snapshots only expired seq2, while queued seq1 remains solely in replay", async () => {
    const { storage, publish } = await fixture();
    const first = publish("fresh-seq1");
    const second = publish("expired-seq2");
    for (let i = 2; i < MAX_ACCOUNT_EVENTS_ROWS; i++) publish(`mixed-age-${i}`);
    expect(storage.count("account_events")).toBe(MAX_ACCOUNT_EVENTS_ROWS);
    expect(storage.count("account_event_delivery_payloads")).toBe(0);
    // Seed the persisted mixed-age boundary (e.g. after clock correction). All
    // acceptance/queue rows came from production publish; only seq2's age changes.
    storage.sql.exec("UPDATE account_events SET occurred_at_ms = ? WHERE id = ?", START - EVENT_RETENTION_MS - 1, second.eventId);
    storage.reopen();
    publish("pruning-write-seq1001");
    expect(storage.count("account_events")).toBe(MAX_ACCOUNT_EVENTS_ROWS);
    expect(storage.rows("SELECT id FROM account_events WHERE seq <= 2")).toEqual([{ id: first.eventId }]);
    expect(storage.rows("SELECT id FROM account_event_delivery_payloads")).toEqual([{ id: second.eventId }]);
    for (const table of ["event_deliveries", "mcp_event_deliveries"]) {
      expect(storage.rows(`SELECT event_id FROM ${table} WHERE event_seq <= 2 ORDER BY event_seq`)).toEqual([
        { event_id: first.eventId }, { event_id: second.eventId },
      ]);
    }
    storage.reopen();
    expect(storage.rows("SELECT id FROM account_event_delivery_payloads")).toEqual([{ id: second.eventId }]);
  });

  it("backfills pre-upgrade queues before first pruning write and cleans up only after BOTH consumers finish", async () => {
    const { storage, publish, pump } = await fixture();
    const first = publish("pre-upgrade");
    expect(storage.count("account_event_delivery_payloads")).toBe(0);
    // Reconstruct the previous schema: queue rows + replay payload, no snapshot table.
    storage.sql.exec("DROP TABLE account_event_delivery_payloads");
    storage.reopen();
    const now = START + EVENT_RETENTION_MS + 1;
    publish("first-upgraded-write", now);
    expect(storage.count("account_events")).toBe(1);
    expect(storage.rows("SELECT id FROM account_event_delivery_payloads")).toEqual([{ id: first.eventId }]);
    storage.reopen();
    const seen: string[] = [];
    const legacy = await pump(now, async (_url, init) => {
      seen.push((JSON.parse(String(init?.body)) as { id: string }).id);
      return new Response(null, { status: 204 });
    }, 1);
    expect(legacy.delivered).toBe(1);
    expect(seen).toEqual([first.eventId]);
    // One queue's acknowledgement cannot collect the other queue's only payload.
    expect(storage.rows("SELECT id FROM account_event_delivery_payloads")).toEqual([{ id: first.eventId }]);
    storage.reopen();
    const sep = await processDueSep3415Deliveries({
      ...ACCOUNT, sql: storage.sql, nowMs: now, maxBatch: 1,
      fetchImpl: async (_url, init) => {
        seen.push((JSON.parse(String(init?.body)) as { eventId: string }).eventId);
        return new Response(null, { status: 204 });
      },
    });
    expect(sep.delivered).toBe(1);
    expect(seen).toEqual([first.eventId, first.eventId]);
    expect(storage.count("account_event_delivery_payloads")).toBe(0);
    storage.reopen();
    expect(storage.count("account_event_delivery_payloads")).toBe(0);
  });

  it.each(["legacy", "sep"])("%s: pre-upgrade missing payload becomes explicit terminal evidence, never a callback or a second attempt", async (mode) => {
    const { storage, publish, pump } = await fixture();
    publish("already-lost-before-upgrade");
    storage.sql.exec("DROP TABLE account_event_delivery_payloads");
    storage.sql.exec("DELETE FROM account_events");
    storage.reopen();
    let callbacks = 0;
    const receiver: typeof fetch = async () => {
      callbacks++;
      return new Response(null, { status: 204 });
    };
    const deliver = () => mode === "legacy" ? pump(START, receiver) : processDueSep3415Deliveries({
      ...ACCOUNT, sql: storage.sql, nowMs: START, fetchImpl: receiver,
    });
    expect(await deliver()).toMatchObject(mode === "legacy" ? { attempted: 1, deadLettered: 1 } : { attempted: 1, abandoned: 1 });
    const table = mode === "legacy" ? "event_deliveries" : "mcp_event_deliveries";
    const diagnostic = storage.rows(`SELECT * FROM ${table}`)[0];
    expect(diagnostic).toMatchObject({ attempts: 1, last_status: null, status: mode === "legacy" ? "dead_letter" : "abandoned" });
    if (mode === "legacy") {
      expect(diagnostic?.last_error).toBe("Stored event payload missing");
      expect(storage.rows("SELECT last_error FROM event_subscriptions")[0]?.last_error).toBe("Stored event payload missing");
    } else {
      expect(diagnostic?.last_error_category).toBe("stored_event_missing");
      expect(storage.rows("SELECT last_error_category, consecutive_failures FROM mcp_event_subscriptions")[0]).toMatchObject({
        last_error_category: "stored_event_missing", consecutive_failures: 1,
      });
    }
    storage.reopen();
    expect(await deliver()).toMatchObject({ attempted: 0 });
    expect(storage.rows(`SELECT * FROM ${table}`)[0]).toEqual(diagnostic);
    expect(callbacks).toBe(0);
  });
});

describe("outbound delivery deterministic acknowledgement and retry schedules", () => {
  it.each([
    ["legacy", "row-cap"], ["sep", "row-cap"], ["legacy", "age"], ["sep", "age"],
  ])("%s/%s: pending payload survives bounded replay history, reopen and retry", async (mode, pruning) => {
    const { storage, source, publish, pump } = await fixture();
    const first = publish("oldest-pending");
    expect(storage.count("account_event_delivery_payloads")).toBe(0);
    const now = pruning === "age" ? START + EVENT_RETENTION_MS + 1 : START + 2000;
    if (pruning === "age") publish("new-event", now);
    else for (let i = 0; i < MAX_ACCOUNT_EVENTS_ROWS; i++) {
      publish(`history-${i}`, START + i + 1);
      if (i === MAX_ACCOUNT_EVENTS_ROWS - 2) expect(storage.count("account_event_delivery_payloads")).toBe(0);
    }
    // Exactly one shared copy for the evicted event, despite two queue owners.
    expect(storage.rows("SELECT id FROM account_event_delivery_payloads")).toEqual([{ id: first.eventId }]);
    storage.reopen();
    // Delivery payload retention must not expand public replay's bounded window.
    const replay = await handleSep3415Method({
      ...ACCOUNT, sql: storage.sql, principal: "offline-device", scopes: {}, nowMs: now,
      method: "events/poll",
      rpcParams: { name: "upstream.event", arguments: { server: source.server }, cursor: "seq:0", maxEvents: 200 },
    });
    expect(replay.truncated).toBe(true);
    expect(replay.events).toHaveLength(pruning === "age" ? 1 : 200);
    expect((replay.events as { eventId: string }[]).some((event) => event.eventId === first.eventId)).toBe(false);
    const seen: string[] = [];
    const receiver: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id?: string; eventId?: string };
      seen.push(String(mode === "legacy" ? body.id : body.eventId));
      return new Response(null, { status: seen.length === 1 ? 503 : 204 });
    };
    const deliver = (nowMs: number) => mode === "legacy" ? pump(nowMs, receiver, 1) : processDueSep3415Deliveries({
      ...ACCOUNT, sql: storage.sql, nowMs, fetchImpl: receiver, maxBatch: 1,
    });
    await deliver(now);
    expect(seen).toEqual([first.eventId]);
    storage.reopen();
    // Make just the retried event due; later events must not hide its payload loss.
    const table = mode === "legacy" ? "event_deliveries" : "mcp_event_deliveries";
    storage.sql.exec(`UPDATE ${table} SET next_attempt_at_ms = ? WHERE event_id != ?`, now + 100_000, first.eventId);
    await deliver(now + 5000);
    expect(seen).toEqual([first.eventId, first.eventId]);
  });

  it("retries lost acknowledgements after backoff with stable event identity/body, including reopen", async () => {
    const { storage, publish, pump } = await fixture();
    const accepted = publish("lost-ack");
    const bodies: string[] = [];
    const attempts: string[] = [];
    const receiver: typeof fetch = async (_url, init) => {
      bodies.push(String(init?.body));
      attempts.push(new Headers(init?.headers).get("X-Mcpfs-Delivery-Attempt")!);
      if (bodies.length === 1) throw new Error("receiver committed but ack was lost");
      return new Response(null, { status: 204 });
    };
    expect(await pump(START, receiver)).toMatchObject({ attempted: 1, retried: 1 });
    const retryAt = START + EVENT_DELIVERY_BACKOFF_MS[0]!;
    expect(queryEarliestEventDeliveryAttempt(storage.sql)).toBe(retryAt);
    storage.reopen();
    expect(await pump(retryAt - 1, receiver)).toMatchObject({ attempted: 0 });
    expect(await pump(retryAt, receiver)).toMatchObject({ attempted: 1, delivered: 1 });
    expect(bodies[0]).toBe(bodies[1]);
    expect(JSON.parse(bodies[0]!).id).toBe(accepted.eventId);
    expect(attempts).toEqual(["1", "2"]);
    expect(storage.count("event_deliveries")).toBe(0);
    expect(queryEarliestEventDeliveryAttempt(storage.sql)).toBeNull();
  });

  it.each([0, 17, 7200])("honors bounded Retry-After=%i on 429 across reopen", async (seconds) => {
    const { storage, publish, pump } = await fixture();
    publish("rate-limit");
    expect(await pump(START, async () => new Response(null, {
      status: 429, headers: { "Retry-After": String(seconds) },
    }))).toMatchObject({ retried: 1 });
    storage.reopen();
    const next = START + Math.min(seconds * 1000, 3_600_000);
    expect(queryEarliestEventDeliveryAttempt(storage.sql)).toBe(next);
    expect(await pump(next, async () => new Response(null, { status: 204 }))).toMatchObject({ delivered: 1 });
  });

  it("dead-letters only after five failed attempts and never retries the terminal row", async () => {
    const { storage, publish, pump } = await fixture();
    publish("exhausted");
    let now = START;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const result = await pump(now, async () => new Response(null, { status: 503 }));
      expect(result).toMatchObject(attempt < 5 ? { retried: 1 } : { deadLettered: 1 });
      expect(storage.rows("SELECT attempts FROM event_deliveries")[0]?.attempts).toBe(attempt);
      storage.reopen();
      if (attempt < 5) now += EVENT_DELIVERY_BACKOFF_MS[attempt - 1]!;
    }
    expect(queryEarliestEventDeliveryAttempt(storage.sql)).toBeNull();
    expect(await pump(now + 1, async () => { throw new Error("terminal delivery retried"); })).toMatchObject({ attempted: 0 });
    expect(storage.rows("SELECT status FROM event_deliveries")[0]?.status).toBe("dead_letter");
  });

  it("a 410 removes the whole subscription queue, not another subscription's durable queue", async () => {
    const { storage, publish, pump } = await fixture();
    publish("one"); publish("two");
    const seen: string[] = [];
    expect(await pump(START, async (_url, init) => {
      seen.push(String(init?.body));
      return new Response(null, { status: 410 });
    })).toMatchObject({ attempted: 1, deletedSubscriptions: 1 });
    storage.reopen();
    expect(seen).toHaveLength(1);
    expect(storage.count("event_subscriptions")).toBe(0);
    expect(storage.count("event_deliveries")).toBe(0);
    expect(storage.count("mcp_event_deliveries")).toBe(2);
    expect(storage.count("account_events")).toBe(2);
  });
});
