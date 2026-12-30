import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { reconcilePresetCatalog } from "../src/account/preset-catalog";
import { ensureAccountSchema, queryToolCatalogRows, upsertServerToolCatalogAtomic } from "../src/account/store";
import { buildValidatedConnectorConfig } from "../src/connectors/registry";

function sqliteStorage() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: (string | number | null)[]) {
      if (bindings.length === 0 && query.includes(";")) { db.exec(query); return { toArray: () => [] }; }
      const statement = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA|WITH)/i.test(query) || /RETURNING/i.test(query)) return { toArray: () => statement.all(...bindings) };
      statement.run(...bindings);
      return { toArray: () => [] };
    },
  };
  return { db, storage: { sql, transactionSync<T>(fn: () => T): T {
    db.exec("BEGIN");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  } } as unknown as DurableObjectStorage };
}

describe("cached Google tool catalog reconciliation", () => {
  it.each(["ready", "error"])("removes old write and generic tools from a %s preset but keeps unrelated servers intact", (status) => {
    const { db, storage } = sqliteStorage();
    try {
      ensureAccountSchema(storage.sql);
      const config = buildValidatedConnectorConfig({ kind: "oauth_api", templateId: "gmail" });
      storage.sql.exec(`INSERT INTO servers (name, url, kind, connector_config_json, has_headers, updated_at, status, oauth_client_enc, oauth_grant_enc, oauth_verified_scope)
        VALUES ('my-inbox', ?, 'oauth_api', ?, 0, '2026-12-30', ?, 'fixture-client', 'fixture-grant', ?)`, config.apiOrigin, JSON.stringify(config), status, config.scopes![0]!);
      upsertServerToolCatalogAtomic(storage, [
        { name: "my-inbox", url: config.apiOrigin, tools: [{ name: "send_message", inputSchema: {} }, { name: "request", inputSchema: {} }] },
        { name: "custom", url: "https://example.org", tools: [{ name: "request", inputSchema: {} }] },
      ], "2026-12-30");
      reconcilePresetCatalog(storage);
      const gmail = queryToolCatalogRows(storage.sql, ["my-inbox"]).map(t => t.tool_name);
      expect(gmail).toContain("get_profile");
      expect(gmail).not.toContain("send_message");
      expect(gmail).not.toContain("request");
      expect(queryToolCatalogRows(storage.sql, ["custom"]).map(t => t.tool_name)).toEqual(["request"]);
      // Even with current names and input schemas, describe must not return retired output metadata.
      const profileOutput = () => queryToolCatalogRows(storage.sql, ["my-inbox"]).find(t => t.tool_name === "get_profile")!.output_schema_json;
      const currentOutput = profileOutput();
      storage.sql.exec("UPDATE tool_catalog SET output_schema_json = ? WHERE server_name = ? AND tool_name = ?",
        '{"type":"array"}', "my-inbox", "get_profile");
      expect(profileOutput()).not.toBe(currentOutput);
      reconcilePresetCatalog(storage);
      expect(profileOutput()).toBe(currentOutput);
      const totalChanges = db.prepare("SELECT total_changes() AS n").get()?.n;
      reconcilePresetCatalog(storage);
      expect(db.prepare("SELECT total_changes() AS n").get()?.n).toBe(totalChanges);
    } finally { db.close(); }
  });
});
