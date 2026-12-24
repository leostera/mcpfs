// Native Spock 0.20 DST target. Production code, file-backed SQLite, no live traffic.
// The model owner defines test blocks in specs-dst/inbound_webhooks.spock.
// Entry exports the run(ctx) protocol required by Spock's built-in Bun driver.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  createIncomingWebhookSource,
  INCOMING_WEBHOOK_DEDUP_RETENTION_MS,
  publishIncomingWebhook,
  type IncomingWebhookStorage,
} from "../src/account/incoming-webhook-store.js";
import { handleInternalEventSubscriptionsRequest } from "../src/account/event-subscriptions.js";
import { handleSep3415Method } from "../src/account/sep3415-events.js";
import type { SqlExecLike } from "../src/account/store.js";

const account = {
  userId: "dst-offline", origin: "https://dst-offline.mcpfs.test",
  env: { MCPFS_MASTER_KEY: "dst-offline-fixture-master-key" },
};
const start = Date.UTC(2026, 11, 23);
interface DstContext {
  readonly seed: number;
  readonly steps: number;
  init(state: unknown): void;
  step(action: string, state: unknown, args: readonly number[]): void;
}

type Request = 0 | 1;
type Command = ["begin" | "commit" | "rollback", Request] | ["restart" | "expire"];

export async function run(ctx: DstContext): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "mcpfs-ingress-dst-"));
  const path = join(dir, "account.sqlite");
  let db = new DatabaseSync(path);
  let failAfter: RegExp | undefined;
  const sql: SqlExecLike = {
    exec: <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) => {
      const rows = db.prepare(query).all(...bindings as SQLInputValue[]) as T[];
      if (failAfter?.test(query)) {
        failAfter = undefined;
        throw new Error("DST interrupted transaction");
      }
      return { toArray: () => rows };
    },
  };
  const storage: IncomingWebhookStorage = {
    sql,
    transactionSync<T>(fn: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const value = fn();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const count = (table: string) => Number(sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).toArray()[0]?.n);
  let randomState = ctx.seed >>> 0;
  const random = () => (randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0);

  async function ingress() {
    const source = await createIncomingWebhookSource({ ...account, storage, name: "orders" });
    const legacy = await handleInternalEventSubscriptionsRequest({
      sql, env: account.env,
      request: new globalThis.Request(`${account.origin}/internal/event-subscriptions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Mcpfs-EventSub-User-Id": account.userId },
        body: JSON.stringify({ callbackUrl: "https://receiver.example/hooks/", topics: ["upstream"] }),
      }),
    });
    if (legacy.status !== 201) throw new Error(`Cannot create legacy subscription: ${legacy.status}`);
    await handleSep3415Method({
      ...account, sql, principal: "offline-device", scopes: {}, nowMs: start,
      method: "events/subscribe",
      rpcParams: {
        name: "upstream.event", arguments: { server: source.server }, ttlMs: null,
        delivery: { mode: "webhook", url: "https://receiver.example/hooks/", secret: `whsec_${Buffer.alloc(32, 1).toString("base64")}` },
      },
      fetchImpl: async () => Response.json({ receivers: ["/hooks/"] }),
    });
    let now = start;
    const pending: [boolean, boolean] = [false, false];
    const absent: [boolean, boolean] = [false, false];
    let expired = false;
    let restarted = false;
    let rolledBack = false;
    let duplicateAfterRestart = false;
    const retained = () => count("incoming_webhook_deliveries") > 0;
    // Adapter-owned fields are request phases and historical flags only. All durable
    // counts, retention and commit-window counts are read back from actual SQLite.
    const observe = () => ({
      pending: pending.map((v, k) => [k, v]),
      observed_absent: absent.map((v, k) => [k, v]),
      retained: retained(), expired, events: count("account_events"),
      legacy_queued: count("event_deliveries"), sep_queued: count("mcp_event_deliveries"),
      window_commits: count("incoming_webhook_deliveries"),
      rolled_back: rolledBack, restarted, duplicate_after_restart: duplicateAfterRestart,
    });
    const publish = () => publishIncomingWebhook({
      ...account, storage, id: source.id, nowMs: now,
      delivery: { deliveryId: "same-source-delivery", eventType: "order.created", bodyBytes: 42 },
    });
    ctx.init(observe());
    // Both stale-snapshot requests COMPLETE before restart: a stale dedup check
    // would double-publish at commit(0). Rollback/retry is exercised separately.
    // Seeded suffix varies enabled request interleavings; faults vary SQL cutpoints.
    const prefix: Command[] = [
      ["begin", 0], ["begin", 1], ["rollback", 0], ["begin", 0],
      ["commit", 1], ["commit", 0], ["restart"], ["begin", 0],
      ["commit", 0], ["expire"], ["begin", 0], ["rollback", 0],
      ["begin", 1], ["commit", 1],
    ];
    const steps = ctx.steps;
    for (let step = 0; step < steps; step++) {
      const enabled: Command[] = [];
      for (const r of [0, 1] as const) {
        if (!pending[r]) enabled.push(["begin", r]);
        else {
          enabled.push(["commit", r]);
          if (!retained()) enabled.push(["rollback", r]);
        }
      }
      if (!restarted) enabled.push(["restart"]);
      if (retained() && !expired) enabled.push(["expire"]);
      const [action, r] = prefix[step] ?? enabled[random() % enabled.length]!;
      if (action === "begin") {
        pending[r!] = true;
        absent[r!] = !retained();
      } else if (action === "commit") {
        const result = publish();
        pending[r!] = false;
        duplicateAfterRestart ||= result.duplicate && restarted;
      } else if (action === "rollback") {
        const cutpoints = [/INSERT INTO event_deliveries/, /INSERT INTO mcp_event_deliveries/, /INSERT INTO incoming_webhook_deliveries/];
        failAfter = cutpoints[random() % cutpoints.length];
        let interrupted = false;
        try { publish(); } catch (error) {
          if (!(error instanceof Error) || error.message !== "DST interrupted transaction") throw error;
          interrupted = true;
        }
        if (!interrupted) throw new Error("Fault injection did not execute");
        pending[r!] = false;
        rolledBack = true;
      } else if (action === "restart") {
        db.close(); db = new DatabaseSync(path);
        pending.fill(false);
        restarted = true;
      } else {
        now += INCOMING_WEBHOOK_DEDUP_RETENTION_MS;
        // Production's lazy cleanup has no standalone API. Apply its exact DELETE
        // at the cutoff; all admission/dedup/fanout decisions still use real publish.
        sql.exec("DELETE FROM incoming_webhook_deliveries WHERE accepted_at_ms <= ?", now - INCOMING_WEBHOOK_DEDUP_RETENTION_MS);
        expired = true;
      }
      ctx.step(`hooks::IngressState::${action}`, observe(), r === undefined ? [] : [r]);
    }
  }

  try {
    await ingress();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
