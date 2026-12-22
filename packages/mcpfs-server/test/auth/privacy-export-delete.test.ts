import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  RpcTarget: class {},
}));
import { describe, expect, it } from "vitest";
import type { AnalyticsDataPoint, AnalyticsDatasetLike } from "../../src/account/identity/analytics.js";
import {
  ensureAccountOwnerSchema,
  executeAccountOwnershipAction,
  type OwnerSqlStorage,
} from "../../src/account/identity/ownership.js";
import {
  collectAccountCleanupTargetsFromSql,
  deleteAccountFromDurableObject,
  exportAccountDataFromSql,
} from "../../src/account/identity/privacy-data.js";
import {
  ensureAccountSchema,
  searchToolCatalogFts,
  type SqlExecLike,
} from "../../src/account/store.js";
import { getDoReadTokenCache } from "../../src/projection/artifacts-cache.js";
import { handleWorkerRequest } from "../../src/index.js";
import type { AccountStub } from "../../src/routes/context.js";
import { generateDeviceToken } from "../../src/secrets.js";

function isSqlStorageValue(v: unknown): v is SqlStorageValue {
  return (
    v === null ||
    typeof v === "string" ||
    typeof v === "number" ||
    v instanceof ArrayBuffer
  );
}

function isPlainSqlRow(v: unknown): v is Record<string, SqlStorageValue> {
  if (typeof v !== "object" || v === null) return false;
  for (const val of Object.values(v)) {
    if (!isSqlStorageValue(val)) return false;
  }
  return true;
}

function createAccountSql(): SqlExecLike & OwnerSqlStorage {
  const db = new DatabaseSync(":memory:");
  const sql: SqlExecLike & OwnerSqlStorage = {
    exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      if (trimmed.includes(";") && bindings.length === 0 && !trimmed.toUpperCase().startsWith("SELECT")) {
        db.exec(trimmed);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(trimmed);
      const args = bindings.map((v) =>
        v === undefined ? null : typeof v === "string" || typeof v === "number" || v === null ? v : String(v),
      );
      if (/^\s*SELECT\b/i.test(trimmed)) {
        const rawRows: unknown[] = stmt.all(...args);
        const out: T[] = [];
        for (const row of rawRows) {
          if (isPlainSqlRow(row)) {
            const plain: Record<string, SqlStorageValue> = {};
            for (const [k, v] of Object.entries(row)) {
              plain[k] = v;
            }
            out.push(Object.assign(Object.create(null), plain));
          }
        }
        return { toArray: () => out };
      }
      stmt.run(...args);
      return { toArray: () => [] };
    },
  };
  ensureAccountSchema(sql);
  ensureAccountOwnerSchema(sql);
  return sql;
}

function makeAccountStub(opts: {
  readonly username: string;
  readonly validToken: string;
  readonly sql: SqlExecLike & OwnerSqlStorage;
  readonly onDeleted: () => void;
}): AccountStub {
  return {
    login: vi.fn(),
    verifyDeviceToken: vi.fn(async (token) =>
      token === opts.validToken
        ? { userId: opts.username, deviceId: "dev-1", deviceName: "Web browser", clientKind: "web" as const }
        : null,
    ),
    listSessions: vi.fn(async () => ({ sessions: [] })),
    mcpOAuthCode: vi.fn(),
    webHandoff: vi.fn(),
    revokeSession: vi.fn(),
    revokeAllSessions: vi.fn(),
    bootstrap: vi.fn(),
    listServers: vi.fn(async () => ({ servers: [], lastSync: null })),
    upsertServer: vi.fn(),
    deleteServer: vi.fn(),
    setServerOAuthClient: vi.fn(),
    prepareServerSignIn: vi.fn(),
    getOAuthFlowStatus: vi.fn(),
    openOAuthFlow: vi.fn(),
    completeOAuthFlow: vi.fn(),
    syncNow: vi.fn(),
    enqueueSync: vi.fn(),
    getSyncOperation: vi.fn(),
    listWorkspaces: vi.fn(),
    ensureWorkspace: vi.fn(),
    deleteWorkspace: vi.fn(),
    repoFiles: vi.fn(),
    agents: vi.fn(),
    providers: vi.fn(),
    invokeTool: vi.fn(),
    listAuditCalls: vi.fn(),
    getAuditCall: vi.fn(),
    queryToolCatalog: vi.fn(),
    ownership: async (action) => {
      if (action.type === "export_data") {
        return {
          ok: true,
          value: { type: "export_data", data: exportAccountDataFromSql(opts.sql, action.username) },
        };
      }
      if (action.type === "delete_account") {
        const targets = collectAccountCleanupTargetsFromSql(opts.sql, action.username);
        opts.onDeleted();
        return {
          ok: true,
          value: {
            type: "delete_account",
            result: {
              deleted: true,
              username: action.username,
              email: targets.email,
              reposDeleted: targets.repoNames.length,
            },
          },
        };
      }
      if (action.type === "update_session_scope") {
        return { ok: false, status: 501, error: "unused" };
      }
      return { ok: true, value: executeAccountOwnershipAction(opts.sql, action) };
    },
  };
}

describe("GDPR Privacy Policy, Data Export, and Account Deletion", () => {
  it("exports user-owned account metadata while strictly excluding encrypted credentials and token hashes", () => {
    const sql = createAccountSql();
    executeAccountOwnershipAction(sql, {
      type: "claim",
      email: "ada@example.com",
      createdAt: "2026-04-01T00:00:00Z",
    });
    sql.exec(
      `INSERT INTO account_meta (id, user_id, user_slug, servers_repo, skills_repo, config_version, next_oauth_generation, created_at)
       VALUES (1, 'ada', 'u-ada', 'u-ada-servers', 'u-ada-skills', 2, 1, '2026-04-01T00:00:00Z')`,
    );
    sql.exec(
      `INSERT INTO servers (name, url, headers_enc, has_headers, updated_at, kind, status)
       VALUES ('linear', 'https://mcp.linear.app/mcp', 'SUPER_SECRET_CIPHERTEXT_HEADERS', 1, '2026-04-02T00:00:00Z', 'mcp', 'ready')`,
    );
    sql.exec(
      `INSERT INTO providers (id, label, config_json, secret_enc, connected_at, updated_at)
       VALUES ('openai', 'OpenAI', '{}', 'SUPER_SECRET_PROVIDER_KEY', 1743552000000, 1743552000000)`,
    );
    sql.exec(
      `INSERT INTO device_sessions (device_id, device_name, token_hash, created_at, expires_at_ms, kind)
       VALUES ('dev-1', 'MacBook', 'SUPER_SECRET_TOKEN_HASH', '2026-04-02T00:00:00Z', 1900000000000, 'cli')`,
    );
    sql.exec(
      `INSERT INTO workspaces (name, repo, remote, created_at)
       VALUES ('notes', 'u-ada-ws-notes', 'https://example.invalid/notes', '2026-04-03T00:00:00Z')`,
    );

    const exported = exportAccountDataFromSql(sql, "ada", "2026-04-17T00:00:00Z");
    expect(exported.schemaVersion).toBe(1);
    expect(exported.account.username).toBe("ada");
    expect(exported.account.email).toBe("ada@example.com");
    expect(exported.servers).toHaveLength(1);
    expect(exported.servers[0]?.name).toBe("linear");
    expect(exported.providers).toHaveLength(1);
    expect(exported.providers[0]?.id).toBe("openai");
    expect(exported.workspaces).toHaveLength(1);
    expect(exported.workspaces[0]?.name).toBe("notes");
    expect(exported.sessions).toHaveLength(1);

    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain("SUPER_SECRET_CIPHERTEXT_HEADERS");
    expect(serialized).not.toContain("SUPER_SECRET_PROVIDER_KEY");
    expect(serialized).not.toContain("SUPER_SECRET_TOKEN_HASH");

    const cleanup = collectAccountCleanupTargetsFromSql(sql, "ada");
    expect(cleanup.email).toBe("ada@example.com");
    expect(cleanup.repoNames).toEqual(["u-ada-servers", "u-ada-skills", "u-ada-ws-notes"]);
  });

  it("serves GET /privacy, GET /api/account/export, and DELETE /api/account with confirmation and full identity/waitlist cleanup", async () => {
    const sql = createAccountSql();
    executeAccountOwnershipAction(sql, {
      type: "claim",
      email: "ada@example.com",
      createdAt: "2026-04-01T00:00:00Z",
    });
    sql.exec(
      `INSERT INTO account_meta (id, user_id, user_slug, servers_repo, skills_repo, config_version, next_oauth_generation, created_at)
       VALUES (1, 'ada', 'u-ada', 'u-ada-servers', 'u-ada-skills', 1, 0, '2026-04-01T00:00:00Z')`,
    );

    const token = generateDeviceToken("ada");
    let accountDeleted = false;
    let identityDeleted = false;
    let leadDeletedEmail: string | null = null;
    const eventsOrder: string[] = [];
    const analyticsEvents: AnalyticsDataPoint[] = [];
    const analytics: AnalyticsDatasetLike = {
      writeDataPoint: (dp) => {
        if (dp) analyticsEvents.push(dp);
      },
    };

    const stub = makeAccountStub({
      username: "ada",
      validToken: token,
      sql,
      onDeleted: () => {
        accountDeleted = true;
        eventsOrder.push("account_deleted");
      },
    });

    const handle = (req: Request) =>
      handleWorkerRequest(req, {}, () => stub, {
        analytics,
        resolveIdentityStub: () => ({
          createChallenge: vi.fn(),
          verifyChallenge: vi.fn(),
          beginUsernameClaim: vi.fn(),
          finishUsernameClaim: vi.fn(),
          clearPendingUsername: vi.fn(),
          getLinkedUsername: async () => "ada",
          deleteIdentity: async () => {
            identityDeleted = true;
            eventsOrder.push("identity_deleted");
            return { ok: true, value: { deleted: true } };
          },
        }),
        resolveWaitlistStub: () => ({
          evaluateSignup: vi.fn(),
          getStats: vi.fn(),
          listLeads: vi.fn(),
          admitEmails: vi.fn(),
          deleteLead: async (email) => {
            leadDeletedEmail = email;
            return { ok: true, value: { deleted: true } };
          },
        }),
      });

    // 1. Public /privacy page
    const privacyRes = await handle(new Request("https://mcpfs.xyz/privacy"));
    expect(privacyRes.status).toBe(200);
    expect(privacyRes.headers.get("Content-Type")).toContain("text/html");
    const privacyHtml = await privacyRes.text();
    expect(privacyHtml).toContain("Privacy Policy");
    expect(privacyHtml).toContain("Export my data");
    expect(privacyHtml).toContain("Delete my account");

    // 2. Data export download
    const exportRes = await handle(
      new Request("https://ada.mcpfs.xyz/api/account/export", {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get("Content-Disposition")).toBe(
      'attachment; filename="mcpfs-account-ada-export.json"',
    );
    expect(exportRes.headers.get("Cache-Control")).toBe("no-store");
    const exportJson: { account: { username: string; email: string } } = await exportRes.json();
    expect(exportJson.account.username).toBe("ada");
    expect(exportJson.account.email).toBe("ada@example.com");

    // 3. Delete rejected without matching username confirmation
    const badDelete = await handle(
      new Request("https://ada.mcpfs.xyz/api/account", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ confirmUsername: "wrong" }),
      }),
    );
    expect(badDelete.status).toBe(400);
    expect(accountDeleted).toBe(false);

    // 4. Delete succeeds with matching @username and wipes Account + Identity + SignupGate lead
    const okDelete = await handle(
      new Request("https://ada.mcpfs.xyz/api/account", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ confirmUsername: "@ada" }),
      }),
    );
    expect(okDelete.status).toBe(200);
    expect(await okDelete.json()).toEqual({
      deleted: true,
      username: "ada",
      reposDeleted: 2,
    });
    expect(accountDeleted).toBe(true);
    expect(identityDeleted).toBe(true);
    expect(leadDeletedEmail).toBe("ada@example.com");
    expect(eventsOrder).toEqual(["identity_deleted", "account_deleted"]);

    // 5. Analytics events contain ZERO PII (no email or username)
    const serializedAnalytics = JSON.stringify(analyticsEvents);
    expect(serializedAnalytics).toContain("account_export");
    expect(serializedAnalytics).toContain("account_delete");
    expect(serializedAnalytics).not.toContain("ada@example.com");
    expect(serializedAnalytics).not.toContain("ada");
  });

  it("aborts DELETE /api/account before wiping Account if Identity deletion fails", async () => {
    const sql = createAccountSql();
    executeAccountOwnershipAction(sql, {
      type: "claim",
      email: "ada@example.com",
      createdAt: "2026-04-01T00:00:00Z",
    });
    let accountDeleted = false;
    const token = "mcpfs_tok_fail_identity_delete";
    const stub = makeAccountStub({
      username: "ada",
      validToken: token,
      sql,
      onDeleted: () => {
        accountDeleted = true;
      },
    });

    const res = await handleWorkerRequest(
      new Request("https://ada.mcpfs.xyz/api/account", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ confirmUsername: "ada" }),
      }),
      {},
      () => stub,
      {
        resolveIdentityStub: () => ({
          createChallenge: vi.fn(),
          verifyChallenge: vi.fn(),
          beginUsernameClaim: vi.fn(),
          finishUsernameClaim: vi.fn(),
          clearPendingUsername: vi.fn(),
          getLinkedUsername: async () => "ada",
          deleteIdentity: async () => ({
            ok: false,
            status: 503,
            error: "Identity DO temporarily unavailable",
          }),
        }),
      },
    );

    expect(res.status).toBe(503);
    expect(accountDeleted).toBe(false);
    const prof = executeAccountOwnershipAction(sql, { type: "get_profile", username: "ada" });
    expect(prof.type === "get_profile" ? prof.profile?.email : null).toBe("ada@example.com");
  });

  it("deleteAccountFromDurableObject wipes all user rows and read-token cache while keeping warm-DO SQLite schema intact", async () => {
    const sql = createAccountSql();
    sql.exec("CREATE TABLE durability_migrations (id INTEGER PRIMARY KEY, name TEXT)");
    sql.exec("INSERT INTO durability_migrations (name) VALUES ('init_v1')");
    executeAccountOwnershipAction(sql, {
      type: "claim",
      email: "ada@example.com",
      createdAt: "2026-04-01T00:00:00Z",
    });
    sql.exec(
      `INSERT INTO account_meta (id, user_id, user_slug, servers_repo, skills_repo, config_version, next_oauth_generation, created_at)
       VALUES (1, 'ada', 'u-ada', 'u-ada-servers', 'u-ada-skills', 1, 0, '2026-04-01T00:00:00Z')`,
    );
    sql.exec(
      `INSERT INTO device_sessions (device_id, device_name, token_hash, created_at, expires_at_ms, kind)
       VALUES ('dev-1', 'MacBook', 'hash123', '2026-04-02T00:00:00Z', 1900000000000, 'cli')`,
    );
    sql.exec(
      `INSERT INTO repo_summaries (repo_name, head_oid, last_commit_json, file_count, updated_at_ms)
       VALUES ('u-ada-skills', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', NULL, 2, 1743552000000)`,
    );
    sql.exec(
      `INSERT INTO tool_catalog (server_name, tool_name, description, input_schema_json, output_schema_json, updated_at)
       VALUES ('linear', 'list_issues', 'List issues', '{}', NULL, '2026-04-02T00:00:00Z')`,
    );
    // Warm FTS5 virtual tables before account deletion
    expect(searchToolCatalogFts(sql, "list_issues", 5).totalMatches).toBe(1);

    const deletedRepos: string[] = [];
    let alarmDeleted = false;
    const fakeCtx = {
      storage: {
        sql,
        deleteAlarm: async () => {
          alarmDeleted = true;
        },
        transactionSync: <T,>(fn: () => T) => fn(),
      },
      getWebSockets: () => [],
    } as unknown as DurableObjectState;

    // Populate in-memory DO read-token cache before deletion.
    const tokenCache = getDoReadTokenCache(fakeCtx);
    await tokenCache.getOrMint("u-ada-skills", async () => ({
      remote: "https://example.invalid/u-ada-skills.git",
      token: "old-secret-read-token",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }));

    const res = await deleteAccountFromDurableObject({
      ctx: fakeCtx,
      artifacts: {
        delete: async (name: string) => {
          deletedRepos.push(name);
          return true;
        },
      } as unknown as Artifacts,
      username: "ada",
    });

    expect(res.deleted).toBe(true);
    expect(res.reposDeleted).toBe(2);
    expect(alarmDeleted).toBe(true);
    expect(deletedRepos.sort()).toEqual(["u-ada-servers", "u-ada-skills"]);

    // Tables MUST still exist on the warm DO (zero rows, no SQLITE_ERROR: no such table)!
    expect(sql.exec("SELECT * FROM account_meta").toArray()).toEqual([]);
    expect(sql.exec("SELECT * FROM device_sessions").toArray()).toEqual([]);
    expect(sql.exec("SELECT * FROM repo_summaries").toArray()).toEqual([]);
    expect(sql.exec("SELECT * FROM account_owner").toArray()).toEqual([]);
    expect(sql.exec("SELECT * FROM tool_catalog").toArray()).toEqual([]);
    expect(sql.exec("SELECT * FROM tool_catalog_fts").toArray()).toEqual([]);
    expect(sql.exec("SELECT * FROM tool_catalog_trigram").toArray()).toEqual([]);
    // FTS5 virtual tables remain uncorrupted and usable on the warm DO after wipe!
    sql.exec(
      `INSERT INTO tool_catalog (server_name, tool_name, description, input_schema_json, output_schema_json, updated_at)
       VALUES ('github', 'create_pr', 'Create a pull request', '{}', NULL, '2026-04-03T00:00:00Z')`,
    );
    expect(searchToolCatalogFts(sql, "pull request", 5).tools[0]?.tool).toBe("create_pr");
    // Durability migration markers MUST survive!
    expect(sql.exec("SELECT name FROM durability_migrations").toArray()).toEqual([{ name: "init_v1" }]);

    // In-memory read-token cache MUST be cleared (subsequent mint runs fresh, never serves old token).
    let freshMints = 0;
    const fresh = await tokenCache.getOrMint("u-ada-skills", async () => {
      freshMints += 1;
      return {
        remote: "https://example.invalid/u-ada-skills.git",
        token: "new-token-after-delete",
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      };
    });
    expect(freshMints).toBe(1);
    expect(fresh.token).toBe("new-token-after-delete");
  });
});
