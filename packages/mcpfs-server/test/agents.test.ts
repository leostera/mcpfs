import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
}));

import { executeAccountAgentAction } from "../src/account/agents";
import { SESSION_COOKIE_NAME } from "../src/account/web-auth";
import { handleWorkerRequest, type AccountStub } from "../src/index";
import { generateDeviceToken, sha256Hex } from "../src/secrets";
import { AsyncMutex } from "../src/sync-lock";
import {
  HttpError,
  parseAgentCreateInput,
  type AgentActionResult,
  type PublicAgentInfo,
} from "../src/types";

interface FakeSessionRow {
  device_id: string;
  device_name: string;
  kind: string;
  token_hash: string;
  created_at: string;
  expires_at_ms: number;
  allowed_servers_json: string | null;
}

interface FakeAgentRow {
  id: string;
  name: string;
  provider: string;
  model: string;
  system_prompt: string;
  endpoint_url: string | null;
  remote_agent_id: string | null;
  allowed_servers_json: string;
  skills_json: string;
  workspace: string | null;
  session_device_id: string | null;
  mcp_token_enc: string | null;
  provider_secret_enc: string | null;
  has_credentials: number;
  status: string;
  created_at: string;
  updated_at: string;
}

function makeFakeAgentStorage() {
  const sessions = new Map<string, FakeSessionRow>();
  const agents = new Map<string, FakeAgentRow>();
  let metaReady = false;

  const sql = {
    exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...args: unknown[]
    ): { toArray(): T[] } {
      const wrap = (rows: readonly Record<string, SqlStorageValue>[]): { toArray(): T[] } => ({
        toArray: () => {
          const out: T[] = [];
          for (const row of rows) {
            const copy = structuredClone(row);
            // Safe generic row adapter for in-memory SQLite test harness.
            out.push(Object.assign(Object.create(null), copy));
          }
          return out;
        },
      });
      const q = query.replace(/\s+/g, " ").trim();
      if (q.startsWith("SELECT user_id, user_slug")) {
        return wrap(
          metaReady
            ? [
                {
                  user_id: "alice",
                  user_slug: "alice-1234",
                  config_version: 0,
                  next_oauth_generation: 0,
                  servers_repo: null,
                  servers_remote: null,
                  skills_repo: null,
                  skills_remote: null,
                  self_origin: "https://alice.mcpfs.xyz",
                  created_at: "2026-01-01T00:00:00.000Z",
                },
              ]
            : [],
        );
      }
      if (q.startsWith("INSERT INTO account_meta") || q.startsWith("INSERT OR IGNORE INTO account_meta")) {
        metaReady = true;
        return wrap([]);
      }
      if (q.startsWith("SELECT MIN(expires_at_ms)")) {
        const vals = [...sessions.values()].map((s) => s.expires_at_ms);
        return wrap([{ min_val: vals.length ? Math.min(...vals) : null }]);
      }
      if (q.startsWith("INSERT INTO device_sessions")) {
        const row: FakeSessionRow = {
          device_id: String(args[0]),
          device_name: String(args[1]),
          kind: "agent",
          token_hash: String(args[2]),
          created_at: String(args[3]),
          expires_at_ms: Number(args[4]),
          allowed_servers_json: args[5] === null ? null : String(args[5]),
        };
        sessions.set(row.device_id, row);
        return wrap([]);
      }
      if (q.startsWith("SELECT expires_at_ms FROM device_sessions WHERE device_id = ?")) {
        const row = sessions.get(String(args[0]));
        const nowMs = Number(args[1]);
        return wrap(row && row.expires_at_ms > nowMs ? [{ expires_at_ms: row.expires_at_ms }] : []);
      }
      if (q.startsWith("DELETE FROM device_sessions WHERE device_id = ?")) {
        sessions.delete(String(args[0]));
        return wrap([]);
      }
      if (q.startsWith("UPDATE device_sessions SET device_name = ?")) {
        const row = sessions.get(String(args[1]));
        if (row) row.device_name = String(args[0]);
        return wrap([]);
      }
      if (q.startsWith("INSERT INTO agents")) {
        const row: FakeAgentRow = {
          id: String(args[0]),
          name: String(args[1]),
          provider: String(args[2]),
          model: String(args[3]),
          system_prompt: String(args[4]),
          endpoint_url: args[5] === null ? null : String(args[5]),
          remote_agent_id: args[6] === null ? null : String(args[6]),
          allowed_servers_json: String(args[7]),
          skills_json: String(args[8]),
          workspace: args[9] === null ? null : String(args[9]),
          session_device_id: args[10] === null ? null : String(args[10]),
          mcp_token_enc: args[11] === null ? null : String(args[11]),
          provider_secret_enc: args[12] === null ? null : String(args[12]),
          has_credentials: Number(args[13]),
          status: "active",
          created_at: String(args[14]),
          updated_at: String(args[15]),
        };
        agents.set(row.id, row);
        return wrap([]);
      }
      if (q.startsWith("UPDATE agents SET")) {
        const id = String(args[13]);
        const prev = agents.get(id);
        if (prev) {
          agents.set(id, {
            ...prev,
            name: String(args[0]),
            model: String(args[1]),
            system_prompt: String(args[2]),
            endpoint_url: args[3] === null ? null : String(args[3]),
            allowed_servers_json: String(args[4]),
            skills_json: String(args[5]),
            workspace: args[6] === null ? null : String(args[6]),
            session_device_id: args[7] === null ? null : String(args[7]),
            mcp_token_enc: args[8] === null ? null : String(args[8]),
            provider_secret_enc: args[9] === null ? null : String(args[9]),
            has_credentials: Number(args[10]),
            status: String(args[11]),
            updated_at: String(args[12]),
          });
        }
        return wrap([]);
      }
      if (q.startsWith("DELETE FROM agents WHERE id = ?")) {
        agents.delete(String(args[0]));
        return wrap([]);
      }
      if (q.includes("FROM agents WHERE id = ?")) {
        const row = agents.get(String(args[0]));
        return wrap(row ? [{ ...row }] : []);
      }
      if (q.includes("FROM agents ORDER BY")) {
        return wrap([...agents.values()].map((r) => ({ ...r })));
      }
      if (q.includes("FROM agents WHERE provider_secret_enc IS NOT NULL")) {
        return wrap(
          [...agents.values()]
            .filter((r) => r.provider_secret_enc !== null)
            .map((r) => ({ id: r.id, provider_secret_enc: r.provider_secret_enc })),
        );
      }
      if (q.includes("FROM servers")) {
        return wrap([]);
      }
      throw new Error(`Unhandled SQL in test: ${q}`);
    },
  };

  const storage = {
    sql,
    transactionSync<T>(fn: () => T): T {
      return fn();
    },
  };

  return { storage, sessions, agents };
}

function makeFakeEnv(): Record<string, unknown> {
  return { MCPFS_MASTER_KEY: "test-master-key-0123456789abcdef0123456789abcdef" };
}

describe("Cloud agents storage, encryption, scoping, run redaction, and atomic revocation", () => {
  it("encrypts credentials at rest, scopes minted agent token, redacts run secrets, and atomically revokes on pause/delete", async () => {
    const { storage, sessions, agents } = makeFakeAgentStorage();
    const sessionLock = new AsyncMutex();
    const env = makeFakeEnv();
    const apiKey = "sk-ant-api03-supersecretkey1234567890abcdef";

    const createRes: AgentActionResult = await executeAccountAgentAction({
      storage,
      env,
      sessionLock,
      armPruneSessions: async () => {},
      rescheduleSessionsAlarm: async () => {},
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: parseAgentCreateInput({
          name: "triage-bot",
          provider: "claude",
          model: "claude-sonnet-4-5",
          systemPrompt: "Triage linear issues",
          allowedServers: ["linear"],
          skills: ["code-review"],
          workspace: "hello-world",
          providerCredential: apiKey,
          registerRemote: false,
        }),
      },
    });

    if (!("agent" in createRes) || !createRes.mcpConnection) {
      throw new Error("Expected agent and mcpConnection on create");
    }
    const createdAgent = createRes.agent;
    const createdConn = createRes.mcpConnection;
    expect(createdAgent.name).toBe("triage-bot");
    expect(createdAgent.provider).toBe("claude");
    expect(createdAgent.allowedServers).toEqual(["linear"]);
    expect(createdAgent.hasCredentials).toBe(true);
    expect(createdAgent.mcpUrl).toBe("https://alice.mcpfs.xyz/mcp");

    // 1. Verify stored credentials are AES-256-GCM encrypted (zero plaintext in SQLite)
    const storedRow = agents.get(createdAgent.id);
    expect(storedRow?.provider_secret_enc).toBeTruthy();
    expect(storedRow?.provider_secret_enc).not.toContain(apiKey);
    expect(storedRow?.mcp_token_enc).toBeTruthy();
    expect(storedRow?.mcp_token_enc).not.toContain(createdConn.token);

    // 2. Verify minted device_session is kind='agent' and strictly scoped to ["linear"]
    const storedSession = sessions.get(createdConn.deviceId);
    expect(storedSession?.kind).toBe("agent");
    expect(storedSession?.device_name).toBe("agent:triage-bot");
    expect(storedSession?.allowed_servers_json).toBe('["linear"]');
    expect(storedSession?.token_hash).toBe(await sha256Hex(createdConn.token));

    // 3. List returns zero plaintext secrets or tokens
    const listRes = await executeAccountAgentAction({
      storage,
      env,
      sessionLock,
      armPruneSessions: async () => {},
      rescheduleSessionsAlarm: async () => {},
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: { op: "list" },
    });
    expect(JSON.stringify(listRes)).not.toContain(apiKey);
    expect(JSON.stringify(listRes)).not.toContain(createdConn.token);

    // 4. Run dispatches to Claude Messages API with scoped MCP token AND redacts echoed secrets!
    let capturedAuthHeader = "";
    let capturedMcpServerToken = "";
    const runRes = await executeAccountAgentAction({
      storage,
      env,
      sessionLock,
      armPruneSessions: async () => {},
      rescheduleSessionsAlarm: async () => {},
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: { op: "run", id: createdAgent.id, input: { prompt: "Summarize open issues" } },
      fetchImpl: async (_url, init) => {
        const hdrs = init?.headers;
        if (hdrs && typeof hdrs === "object" && !Array.isArray(hdrs) && "x-api-key" in hdrs) {
          capturedAuthHeader = String(hdrs["x-api-key"]);
        }
        const parsedBody: { mcp_servers?: Array<{ authorization_token?: string }> } = JSON.parse(
          String(init?.body ?? "{}"),
        );
        capturedMcpServerToken = parsedBody.mcp_servers?.[0]?.authorization_token ?? "";
        return Response.json({
          id: "msg_123",
          content: [
            {
              type: "text",
              text: `Done! Echoed key=${apiKey} and mcp=${createdConn.token}`,
            },
          ],
        });
      },
    });
    expect(capturedAuthHeader).toBe(apiKey);
    expect(capturedMcpServerToken).toBe(createdConn.token);
    if (!("output" in runRes)) throw new Error("Expected run output");
    expect(runRes.output).not.toContain(apiKey);
    expect(runRes.output).not.toContain(createdConn.token);
    expect(runRes.output).toContain("[REDACTED]");

    // 5. Pause atomically revokes the session token and blocks further runs
    const pauseRes = await executeAccountAgentAction({
      storage,
      env,
      sessionLock,
      armPruneSessions: async () => {},
      rescheduleSessionsAlarm: async () => {},
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: { op: "update", id: createdAgent.id, input: { status: "paused" } },
    });
    if (!("agent" in pauseRes)) throw new Error("Expected updated agent");
    expect(pauseRes.agent.status).toBe("paused");
    expect(pauseRes.agent.sessionDeviceId).toBeNull();
    expect(sessions.has(createdConn.deviceId)).toBe(false);

    await expect(
      executeAccountAgentAction({
        storage,
        env,
        sessionLock,
        armPruneSessions: async () => {},
        rescheduleSessionsAlarm: async () => {},
        userId: "alice",
        selfOrigin: "https://alice.mcpfs.xyz",
        action: { op: "run", id: createdAgent.id, input: { prompt: "Should fail" } },
      }),
    ).rejects.toThrow(/paused or revoked/i);

    // 6. Resume mints a new scoped token, and Delete atomically revokes + wipes agent
    const resumeRes = await executeAccountAgentAction({
      storage,
      env,
      sessionLock,
      armPruneSessions: async () => {},
      rescheduleSessionsAlarm: async () => {},
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: { op: "update", id: createdAgent.id, input: { status: "active" } },
    });
    if (!("agent" in resumeRes)) throw new Error("Expected resumed agent");
    expect(resumeRes.agent.status).toBe("active");
    expect(resumeRes.mcpConnection?.token).toBeTruthy();
    const resumedDeviceId = resumeRes.mcpConnection?.deviceId ?? "";
    expect(sessions.has(resumedDeviceId)).toBe(true);

    const delRes = await executeAccountAgentAction({
      storage,
      env,
      sessionLock,
      armPruneSessions: async () => {},
      rescheduleSessionsAlarm: async () => {},
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: { op: "delete", id: createdAgent.id },
    });
    expect(delRes).toEqual({
      deleted: true,
      id: createdAgent.id,
      revokedDeviceId: resumedDeviceId,
    });
    expect(sessions.has(resumedDeviceId)).toBe(false);
    expect(agents.has(createdAgent.id)).toBe(false);
  });

  it("serializes concurrent update narrowing + rename/rotate without resurrecting broader grants and rejects runs with dead sessions", async () => {
    const { storage, sessions, agents } = makeFakeAgentStorage();
    const sessionLock = new AsyncMutex();
    const env = makeFakeEnv();

    const created = await executeAccountAgentAction({
      storage,
      env,
      sessionLock,
      armPruneSessions: async () => {},
      rescheduleSessionsAlarm: async () => {},
      userId: "alice",
      selfOrigin: "https://alice.mcpfs.xyz",
      action: {
        op: "create",
        input: parseAgentCreateInput({
          name: "race-bot",
          provider: "custom",
          endpointUrl: "https://agent.example.workers.dev/run",
          allowedServers: ["linear", "github"],
          providerCredential: "custom-secret-9988776655",
        }),
      },
    });
    if (!("agent" in created) || !created.mcpConnection) throw new Error("Expected created agent");
    const agentId = created.agent.id;
    const origDeviceId = created.mcpConnection.deviceId;

    // Concurrent narrow (["linear"]) + rename/rotateToken must NEVER revert allowedServers back to ["github", "linear"]!
    const [narrowRes, renameRes] = await Promise.all([
      executeAccountAgentAction({
        storage,
        env,
        sessionLock,
        armPruneSessions: async () => {},
        rescheduleSessionsAlarm: async () => {},
        userId: "alice",
        selfOrigin: "https://alice.mcpfs.xyz",
        action: { op: "update", id: agentId, input: { allowedServers: ["linear"] } },
      }),
      executeAccountAgentAction({
        storage,
        env,
        sessionLock,
        armPruneSessions: async () => {},
        rescheduleSessionsAlarm: async () => {},
        userId: "alice",
        selfOrigin: "https://alice.mcpfs.xyz",
        action: { op: "update", id: agentId, input: { name: "race-bot-v2", rotateToken: true } },
      }),
    ]);

    expect("agent" in narrowRes && "agent" in renameRes).toBe(true);
    expect(sessions.has(origDeviceId)).toBe(false);
    const finalAgent = agents.get(agentId);
    expect(finalAgent?.allowed_servers_json).toBe('["linear"]');
    const liveSession = finalAgent?.session_device_id ? sessions.get(finalAgent.session_device_id) : undefined;
    expect(liveSession?.allowed_servers_json).toBe('["linear"]');

    // If the underlying device_session is deleted externally, runAgent rejects with 409 instead of forwarding a dead token
    if (finalAgent?.session_device_id) {
      sessions.delete(finalAgent.session_device_id);
    }
    await expect(
      executeAccountAgentAction({
        storage,
        env,
        sessionLock,
        armPruneSessions: async () => {},
        rescheduleSessionsAlarm: async () => {},
        userId: "alice",
        selfOrigin: "https://alice.mcpfs.xyz",
        action: { op: "run", id: agentId, input: { prompt: "Should reject dead session" } },
      }),
    ).rejects.toThrow(/paused or revoked/i);
  });
});

describe("Agents HTTP routes, SPA fallback, CSRF Origin, and least-privilege scope", () => {
  const fullToken = generateDeviceToken("alice");
  const agentToken = generateDeviceToken("alice");
  const cookieHeader = `${SESSION_COOKIE_NAME}=${fullToken}`;
  const fakeAssets = {
    fetch: async () =>
      new Response("<!doctype html><div id='root'></div>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
  };

  function makeStub(): AccountStub {
    const unimplemented = async (): Promise<never> => {
      throw new Error("Unexpected call");
    };
    const sampleAgent: PublicAgentInfo = {
      id: "agent-1",
      name: "cf-worker-agent",
      provider: "cloudflare",
      model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      systemPrompt: "Helpful agent",
      endpointUrl: "https://agent.example.workers.dev/run",
      remoteAgentId: null,
      allowedServers: ["linear"],
      skills: [],
      workspace: "hello-world",
      sessionDeviceId: "dev-agent-1",
      mcpUrl: "https://alice.mcpfs.xyz/mcp",
      status: "active",
      hasCredentials: true,
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
    };

    return {
      login: unimplemented,
      verifyDeviceToken: async (token) => {
        if (token === fullToken) {
          return { userId: "alice", deviceId: "web-1", deviceName: "Browser", kind: "web" };
        }
        if (token === agentToken) {
          return {
            userId: "alice",
            deviceId: "dev-agent-1",
            deviceName: "agent:cf-worker-agent",
            kind: "agent",
            allowedServers: ["linear"],
          };
        }
        return null;
      },
      listSessions: unimplemented,
      mcpOAuthCode: unimplemented,
      webHandoff: unimplemented,
      revokeSession: unimplemented,
      revokeAllSessions: unimplemented,
      bootstrap: unimplemented,
      listServers: unimplemented,
      upsertServer: unimplemented,
      deleteServer: unimplemented,
      setServerOAuthClient: unimplemented,
      prepareServerSignIn: unimplemented,
      getOAuthFlowStatus: unimplemented,
      openOAuthFlow: unimplemented,
      completeOAuthFlow: unimplemented,
      syncNow: unimplemented,
      enqueueSync: unimplemented,
      getSyncOperation: unimplemented,
      listWorkspaces: unimplemented,
      ensureWorkspace: unimplemented,
      deleteWorkspace: unimplemented,
      repoFiles: unimplemented,
      agents: async (_userId, action) => {
        if (action.op === "list") return { ok: true, value: { agents: [sampleAgent] } };
        if (action.op === "create") {
          return {
            ok: true,
            value: {
              agent: sampleAgent,
              mcpConnection: {
                url: sampleAgent.mcpUrl,
                token: agentToken,
                deviceId: "dev-agent-1",
                expiresAt: "2026-07-01T00:00:00.000Z",
              },
            },
          };
        }
        if (action.op === "delete") {
          return {
            ok: true,
            value: { deleted: true, id: action.id, revokedDeviceId: "dev-agent-1" },
          };
        }
        return { ok: false, status: 400, error: "Unsupported" };
      },
      invokeTool: async (_userId, input, _origin, caller) => {
        if (caller?.allowedServers && !caller.allowedServers.includes(input.server)) {
          return {
            ok: false,
            status: 403,
            error: `Server "${input.server}" not allowed`,
            errorCode: "server_not_allowed",
          };
        }
        return { ok: true, value: { content: [{ type: "text", text: "ok" }] } };
      },
      listAuditCalls: unimplemented,
    getAuditCall: unimplemented,
      queryToolCatalog: unimplemented,
    };
  }

  it("serves /agents SPA with private, no-cache and enforces CSRF + least-privilege scope on /api/agents and /api/rpc", async () => {
    const stub = makeStub();
    const handle = (req: Request) =>
      handleWorkerRequest(req, {}, () => stub, { assets: fakeAssets });

    // SPA /agents serves HTML with private, no-cache
    const spaRes = await handle(new Request("https://alice.mcpfs.xyz/agents"));
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get("Cache-Control")).toBe("private, no-cache");

    // Unauthenticated GET /api/agents rejected with 401
    const unauthRes = await handle(new Request("https://alice.mcpfs.xyz/api/agents"));
    expect(unauthRes.status).toBe(401);

    // Cross-origin CSRF blocked on POST /api/agents
    const csrfRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/agents", {
        method: "POST",
        headers: {
          Cookie: cookieHeader,
          Origin: "https://evil.example",
          "X-Requested-With": "mcpfs-web",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "x", provider: "custom" }),
      }),
    );
    expect(csrfRes.status).toBe(403);

    // Agent's own scoped token CANNOT list or manage agents (403 scoped_session_forbidden)
    const agentSelfRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/agents", {
        headers: { Authorization: `Bearer ${agentToken}` },
      }),
    );
    expect(agentSelfRes.status).toBe(403);

    // Agent's scoped token CAN call allowed server "linear" and CANNOT call disallowed "github"
    const okRpc = await handle(
      new Request("https://alice.mcpfs.xyz/api/rpc", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ server: "linear", tool: "listIssues", arguments: {} }),
      }),
    );
    expect(okRpc.status).toBe(200);

    const blockedRpc = await handle(
      new Request("https://alice.mcpfs.xyz/api/rpc", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ server: "github", tool: "listRepos", arguments: {} }),
      }),
    );
    expect(blockedRpc.status).toBe(403);

    // Full web session creates and deletes agent cleanly
    const createRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/agents", {
        method: "POST",
        headers: {
          Cookie: cookieHeader,
          Origin: "https://alice.mcpfs.xyz",
          "X-Requested-With": "mcpfs-web",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "cf-worker-agent",
          provider: "cloudflare",
          allowedServers: ["linear"],
        }),
      }),
    );
    expect(createRes.status).toBe(201);

    const delRes = await handle(
      new Request("https://alice.mcpfs.xyz/api/agents/agent-1", {
        method: "DELETE",
        headers: {
          Cookie: cookieHeader,
          Origin: "https://alice.mcpfs.xyz",
          "X-Requested-With": "mcpfs-web",
        },
      }),
    );
    expect(delRes.status).toBe(200);

    // Non-HTTPS endpoint rejected by Zod/parser
    expect(() =>
      parseAgentCreateInput({
        name: "bad",
        provider: "cloudflare",
        endpointUrl: "http://evil.example/run",
      }),
    ).toThrow(HttpError);
  });
});
