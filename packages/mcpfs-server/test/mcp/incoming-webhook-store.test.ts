import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ensureEventSubscriptionsSchema } from "../../src/account/event-subscriptions.js";
import {
  createIncomingWebhookSource,
  ensureIncomingWebhookSchema,
  INCOMING_WEBHOOK_DEDUP_RETENTION_MS,
  listIncomingWebhookSources,
  MAX_INCOMING_WEBHOOK_DELIVERIES,
  MAX_INCOMING_WEBHOOK_SOURCES,
  publishIncomingWebhook,
  readIncomingWebhookSecret,
  revokeIncomingWebhookSource,
  type IncomingWebhookStorage,
} from "../../src/account/incoming-webhook-store.js";
import { broadcastRecordedAccountEvent, registerAccountEventSink } from "../../src/account/mcp/ws-events-hub.js";
import { ensureSep3415EventsSchema, handleSep3415Method } from "../../src/account/sep3415-events.js";
import { isRecord } from "../../src/types.js";

const account = {
  env: { MCPFS_MASTER_KEY: "synthetic-incoming-webhook-storage-test-master-key" },
  userId: "synthetic-alice",
  origin: "https://synthetic-alice.mcpfs.xyz",
};
const nowMs = Date.parse("2026-12-23T12:00:00Z");
const delivery = { deliveryId: "synthetic-delivery-1", eventType: "order.created", bodyBytes: 101 };
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function makeStorage(path = ":memory:"): IncomingWebhookStorage {
  const db = new DatabaseSync(path);
  cleanup.push(() => db.close());
  return {
    sql: {
      exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
        query: string, ...bindings: unknown[]
      ): { toArray(): T[] } {
        if (bindings.length === 0) {
          // SELECT needs a result; all other unbound statements here are schema/trigger setup.
          if (!query.trim().toUpperCase().startsWith("SELECT")) {
            db.exec(query);
            return { toArray: () => [] };
          }
        }
        const values = bindings.map((value) => {
          if (value === null || typeof value === "string" || typeof value === "number") return value;
          throw new Error("Unexpected test SQL binding");
        });
        const statement = db.prepare(query);
        const returnsRows = /^\s*SELECT/i.test(query) || /RETURNING/i.test(query);
        const rows = returnsRows ? statement.all(...values) : (statement.run(...values), []);
        return { toArray: () => rows.map((row) => Object.assign(Object.create(null), row)) };
      },
    },
    transactionSync<T>(fn: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

async function source(storage: IncomingWebhookStorage, name = "orders") {
  return createIncomingWebhookSource({ ...account, storage, name });
}

function publish(storage: IncomingWebhookStorage, id: string, overrides = {}) {
  return publishIncomingWebhook({ ...account, storage, id, delivery, nowMs, ...overrides });
}

function count(storage: IncomingWebhookStorage, table: string): number {
  const value = storage.sql.exec(`SELECT COUNT(*) AS count FROM ${table}`).toArray()[0]?.count;
  if (typeof value !== "number") throw new Error("Missing test count");
  return value;
}

function seedSubscriptions(storage: IncomingWebhookStorage, server = "incoming:orders") {
  const { sql } = storage;
  ensureEventSubscriptionsSchema(sql);
  ensureSep3415EventsSchema(sql);
  const createdAt = new Date(nowMs).toISOString();
  sql.exec(`INSERT INTO event_subscriptions
    (id, callback_url, secret_enc, topics_json, filters_json, created_at, updated_at)
    VALUES ('legacy', 'https://synthetic.example/hooks', 'unused', '["upstream"]', ?, ?, ?)`,
  JSON.stringify({ servers: [server], eventTypes: ["incoming.order.created"] }), createdAt, createdAt);
  sql.exec(`INSERT INTO mcp_event_subscriptions
    (id, principal, callback_url, event_name, canonical_args_json, secret_enc, created_at, updated_at)
    VALUES ('sep', 'synthetic', 'https://synthetic.example/hooks', 'upstream.event', ?, 'unused', ?, ?)`,
  JSON.stringify({ server, eventType: "incoming.order.created" }), createdAt, createdAt);
}

describe("incoming webhook source storage", () => {
  it("returns a generated secret only on creation, encrypts it, and keeps listing private", async () => {
    const storage = makeStorage();
    const created = await source(storage);
    expect(created).toMatchObject({ name: "orders", server: "incoming:orders", active: true });
    expect(created.id).toMatch(/^iwh_[0-9a-f]{32}$/);
    expect(created.webhookSecret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(created.uri).toBe(`mcpfs://incoming-webhooks/${created.id}`);
    expect(created.webhookUrl).toBe(`${account.origin}/api/webhooks/incoming/${created.id}`);
    const stored = storage.sql.exec("SELECT * FROM incoming_webhook_sources").toArray();
    expect(JSON.stringify(stored)).not.toContain(created.webhookSecret);
    expect(await readIncomingWebhookSecret({ ...account, sql: storage.sql, id: created.id })).toBe(created.webhookSecret);
    const listed = listIncomingWebhookSources(storage.sql, account.origin, account.userId);
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty("webhookSecret");
    expect(listed[0]).not.toHaveProperty("secret_enc");
    await expect(readIncomingWebhookSecret({ ...account, userId: "synthetic-bob", sql: storage.sql, id: created.id })).rejects.toThrow();
  });

  it("does not share sources, dedup state, or names between accounts", async () => {
    const alice = makeStorage();
    const bob = makeStorage();
    const a = await source(alice);
    const b = await createIncomingWebhookSource({ ...account, userId: "synthetic-bob", storage: bob, name: "orders" });
    expect(a.id).not.toBe(b.id);
    expect(() => publish(bob, a.id)).toThrow("Unknown incoming webhook source");
    expect(listIncomingWebhookSources(bob.sql, account.origin, "synthetic-bob").map((s) => s.id)).toEqual([b.id]);
  });

  it("rejects invalid/reserved names and duplicate concurrent provisioning", async () => {
    const storage = makeStorage();
    for (const name of ["", "incoming:trusted", "../orders", "ORDERS", "a".repeat(64), null]) {
      await expect(createIncomingWebhookSource({ ...account, storage, name })).rejects.toMatchObject({ status: 400 });
    }
    const results = await Promise.allSettled([source(storage), source(storage)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(count(storage, "incoming_webhook_sources")).toBe(1);
  });

  it("revokes idempotently, erases the signing envelope, and cannot publish after verification races revoke", async () => {
    const storage = makeStorage();
    const created = await source(storage);
    await readIncomingWebhookSecret({ ...account, sql: storage.sql, id: created.id });
    revokeIncomingWebhookSource(storage.sql, created.id);
    revokeIncomingWebhookSource(storage.sql, created.id);
    expect(listIncomingWebhookSources(storage.sql, account.origin, account.userId)[0]?.active).toBe(false);
    expect(storage.sql.exec("SELECT secret_enc FROM incoming_webhook_sources").toArray()[0]?.secret_enc).toBe("");
    expect(() => publish(storage, created.id)).toThrow("Unknown incoming webhook source");
    await expect(readIncomingWebhookSecret({ ...account, sql: storage.sql, id: created.id })).rejects.toMatchObject({ status: 404 });
    await expect(source(storage)).rejects.toMatchObject({ status: 409 });
  });

  it("bounds all source records, including tombstones", async () => {
    const storage = makeStorage();
    ensureIncomingWebhookSchema(storage.sql);
    for (let i = 0; i < MAX_INCOMING_WEBHOOK_SOURCES; i++) {
      storage.sql.exec(`INSERT INTO incoming_webhook_sources (id, name, secret_enc, active, created_at)
        VALUES (?, ?, '', 0, 'synthetic')`, `iwh_${i}`, `source-${i}`);
    }
    await expect(source(storage)).rejects.toMatchObject({ status: 429 });
  });
});

describe("incoming webhook durable publication", () => {
  it("records once through both real subscription queues without raw content or connector impersonation", async () => {
    const storage = makeStorage();
    const created = await source(storage);
    seedSubscriptions(storage);
    const first = publish(storage, created.id);
    const retry = publish(storage, created.id);
    expect(first.duplicate).toBe(false);
    expect(retry).toEqual({ duplicate: true, eventId: first.eventId });
    for (const table of ["account_events", "event_deliveries", "mcp_event_deliveries", "incoming_webhook_deliveries"]) {
      expect(count(storage, table)).toBe(1);
    }
    expect(first.event).toMatchObject({ type: "upstream.event", server: "incoming:orders", eventType: "incoming.order.created", uri: created.uri });
    expect(first.event?.payload).toEqual({ kind: "incoming-webhook", sourceId: created.id, sourceName: "orders", bodyBytes: 101 });
    expect(JSON.stringify(storage.sql.exec("SELECT * FROM account_events").toArray())).not.toContain(created.webhookSecret);
    const internal = publish(storage, created.id, { delivery: { ...delivery, deliveryId: "other", eventType: "server.changed" } });
    expect(internal.event).toMatchObject({ type: "upstream.event", eventType: "incoming.server.changed", server: "incoming:orders" });
  });

  it("rolls back replay, both outbound queues, and dedup if any durable write fails; retry can succeed", async () => {
    const storage = makeStorage();
    const created = await source(storage);
    seedSubscriptions(storage);
    storage.sql.exec(`CREATE TRIGGER synthetic_failure BEFORE INSERT ON incoming_webhook_deliveries
      BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END`);
    expect(() => publish(storage, created.id)).toThrow("synthetic storage failure");
    for (const table of ["account_events", "event_deliveries", "mcp_event_deliveries", "incoming_webhook_deliveries"]) {
      expect(count(storage, table)).toBe(0);
    }
    storage.sql.exec("DROP TRIGGER synthetic_failure");
    expect(publish(storage, created.id).duplicate).toBe(false);
    expect(count(storage, "account_events")).toBe(1);
  });

  it("replays and filters via the existing MCP events/poll cursor, with scopes enforced", async () => {
    const storage = makeStorage();
    const created = await source(storage);
    const other = await source(storage, "billing");
    publish(storage, other.id);
    const expected = publish(storage, created.id);
    const poll = async (arguments_: Record<string, string>, scopes = {}, cursor: unknown = "seq:0") =>
      handleSep3415Method({ ...account, sql: storage.sql, principal: "synthetic", scopes,
        method: "events/poll", rpcParams: { name: "upstream.event", arguments: arguments_, cursor }, nowMs: nowMs + 1000 });
    const page = await poll({ server: created.server, eventType: "incoming.order.created", uriPrefix: created.uri });
    expect(page.cursor).toBe("seq:2");
    expect(page.events).toHaveLength(1);
    expect(page.events).toEqual([expect.objectContaining({ eventId: expected.eventId, data: expect.objectContaining({ server: created.server }) })]);
    expect((await poll({ server: created.server }, {}, page.cursor)).events).toEqual([]);
    expect((await poll({ server: "orders" })).events).toEqual([]);
    expect((await poll({}, { allowedServers: ["trusted-connector"] })).events).toEqual([]);
    await expect(poll({ server: created.server }, { allowedServers: ["trusted-connector"] })).rejects.toMatchObject({ code: -32024 });
  });

  it("keeps signed delivery ids independent between sources and bounds retention", async () => {
    const storage = makeStorage();
    const a = await source(storage);
    const b = await source(storage, "billing");
    expect(publish(storage, a.id).duplicate).toBe(false);
    expect(publish(storage, b.id).duplicate).toBe(false);
    expect(publish(storage, a.id, { nowMs: nowMs + INCOMING_WEBHOOK_DEDUP_RETENTION_MS - 1 }).duplicate).toBe(true);
    expect(publish(storage, a.id, { nowMs: nowMs + INCOMING_WEBHOOK_DEDUP_RETENTION_MS }).duplicate).toBe(false);
    expect(count(storage, "incoming_webhook_deliveries")).toBe(1);
  });

  it("fails closed on capacity without evicting retry keys, then admits after expiration", async () => {
    const storage = makeStorage();
    const created = await source(storage);
    const first = publish(storage, created.id);
    storage.transactionSync(() => {
      for (let i = 1; i < MAX_INCOMING_WEBHOOK_DELIVERIES; i++) {
        storage.sql.exec("INSERT INTO incoming_webhook_deliveries VALUES (?, ?, ?, ?)", created.id, `synthetic-${i}`, nowMs, "synthetic-event");
      }
    });
    expect(() => publish(storage, created.id, { delivery: { ...delivery, deliveryId: "new" } })).toThrow("retry capacity reached");
    expect(publish(storage, created.id)).toEqual({ duplicate: true, eventId: first.eventId });
    expect(count(storage, "account_events")).toBe(1);
    expect(publish(storage, created.id, { delivery: { ...delivery, deliveryId: "new" }, nowMs: nowMs + INCOMING_WEBHOOK_DEDUP_RETENTION_MS }).duplicate).toBe(false);
    expect(count(storage, "incoming_webhook_deliveries")).toBe(1);
  });

  it("deduplicates across a real SQLite reopen, not an in-memory process cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcpfs-incoming-test-"));
    cleanup.push(() => rmSync(dir, { recursive: true }));
    const file = join(dir, "disposable.sqlite");
    const storage = makeStorage(file);
    const created = await source(storage);
    const first = publish(storage, created.id);
    cleanup.pop()?.(); // Close before reopening.
    const reopened = makeStorage(file);
    expect(publish(reopened, created.id)).toEqual({ duplicate: true, eventId: first.eventId });
    expect(count(reopened, "account_events")).toBe(1);
    expect(await readIncomingWebhookSecret({ ...account, sql: reopened.sql, id: created.id })).toBe(created.webhookSecret);
  });

  it("rejects malformed metadata before publication and respects subscriber source filters", async () => {
    const storage = makeStorage();
    const created = await source(storage);
    seedSubscriptions(storage, "trusted-connector");
    for (const bad of [{ deliveryId: "" }, { deliveryId: "a".repeat(129) }, { eventType: "trusted:internal" }, { bodyBytes: -1 }, { bodyBytes: 65537 }]) {
      expect(() => publish(storage, created.id, { delivery: { ...delivery, ...bad } })).toThrow("Invalid verified");
    }
    publish(storage, created.id);
    expect(count(storage, "event_deliveries")).toBe(0);
    expect(count(storage, "mcp_event_deliveries")).toBe(0);
  });

  it("socket broadcast of an already committed event never invokes the durable sink again", async () => {
    const storage = makeStorage();
    const created = await source(storage);
    const result = publish(storage, created.id);
    if (!result.event) throw new Error("Missing test event");
    let sinkCalls = 0;
    const ctx = { acceptWebSocket() {}, getWebSockets: () => [] };
    registerAccountEventSink(ctx, () => { sinkCalls++; });
    expect(broadcastRecordedAccountEvent(ctx, result.event)).toBe(0);
    expect(sinkCalls).toBe(0);
    const encoded = storage.sql.exec("SELECT event_json FROM account_events").toArray()[0]?.event_json;
    if (typeof encoded !== "string") throw new Error("Missing stored event");
    const parsed: unknown = JSON.parse(encoded);
    expect(isRecord(parsed) && parsed.type).toBe("upstream.event");
  });
});
