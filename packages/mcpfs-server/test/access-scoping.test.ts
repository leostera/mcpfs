import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  extractSkillNameFromPath,
  isSkillAllowed,
  isSkillPathAllowed,
  isWorkspaceAllowed,
  parseUpdateSessionScopeInput,
} from "../src/auth.js";
import type {
  AccountLifecycleAction,
  AccountLifecycleActionResult,
} from "../src/account/identity/privacy-data.js";
import { SESSION_COOKIE_NAME } from "../src/account/web-auth.js";
import {
  broadcastAccountEvent,
  buildInternalEventsRequest,
  canDeliverEventToAttachment,
  updateDeviceWebSocketScopes,
  WS_INTERNAL_ALLOWED_SKILLS_HEADER,
  WS_INTERNAL_ALLOWED_WORKSPACES_HEADER,
  type WebSocketHostContext,
  type WsEventAttachment,
} from "../src/account/mcp/ws-events-hub.js";
import { handleWorkerRequest, type AccountStub } from "../src/index.js";
import { generateDeviceToken } from "../src/secrets.js";
import type {
  BootstrapPayload,
  PublicSessionInfo,
  RepoFileAction,
  RepoFileActionResult,
  WorkspaceRepoInfo,
} from "../src/types.js";

async function readJson<T>(res: Response): Promise<T> {
  return res.json();
}

function makeScopedHarness() {
  const adminWebToken = generateDeviceToken("alice");
  const clientToken = generateDeviceToken("alice");

  const sessionState: {
    allowedServers?: readonly string[];
    allowedSkills?: readonly string[];
    allowedWorkspaces?: readonly string[];
  } = {};

  const stub: AccountStub = {
    login: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    verifyDeviceToken: vi.fn(async (tok: string) => {
      if (tok === adminWebToken) {
        return { deviceId: "web-admin", deviceName: "Browser", userId: "alice" };
      }
      if (tok === clientToken) {
        return {
          deviceId: "dev-agent",
          deviceName: "Axo Agent",
          userId: "alice",
          ...(sessionState.allowedServers !== undefined
            ? { allowedServers: sessionState.allowedServers }
            : {}),
          ...(sessionState.allowedSkills !== undefined
            ? { allowedSkills: sessionState.allowedSkills }
            : {}),
          ...(sessionState.allowedWorkspaces !== undefined
            ? { allowedWorkspaces: sessionState.allowedWorkspaces }
            : {}),
        };
      }
      return null;
    }),
    ownership: vi.fn(
      async (action: AccountLifecycleAction): Promise<
        { readonly ok: true; readonly value: AccountLifecycleActionResult } |
        { readonly ok: false; readonly status: number; readonly error: string }
      > => {
        if (action.type !== "update_session_scope") {
          return { ok: false, status: 400, error: "unsupported" };
        }
        if (action.deviceId !== "dev-agent") {
          return { ok: false, status: 404, error: `Unknown device "${action.deviceId}"` };
        }
        const { input } = action;
        if (input.allowedServers !== undefined) {
          sessionState.allowedServers = input.allowedServers === null ? undefined : input.allowedServers;
        }
        if (input.allowedSkills !== undefined) {
          sessionState.allowedSkills = input.allowedSkills === null ? undefined : input.allowedSkills;
        }
        if (input.allowedWorkspaces !== undefined) {
          sessionState.allowedWorkspaces =
            input.allowedWorkspaces === null ? undefined : input.allowedWorkspaces;
        }
        const session: PublicSessionInfo = {
          deviceId: "dev-agent",
          deviceName: "Axo Agent",
          kind: "oauth",
          createdAt: "2026-12-10T00:00:00.000Z",
          expiresAt: "2027-01-10T00:00:00.000Z",
          ...(sessionState.allowedServers !== undefined
            ? { allowedServers: sessionState.allowedServers }
            : {}),
          ...(sessionState.allowedSkills !== undefined
            ? { allowedSkills: sessionState.allowedSkills }
            : {}),
          ...(sessionState.allowedWorkspaces !== undefined
            ? { allowedWorkspaces: sessionState.allowedWorkspaces }
            : {}),
        };
        return { ok: true, value: { type: "update_session_scope", session } };
      },
    ),
    listSessions: vi.fn(async () => ({ sessions: [] })),
    mcpOAuthCode: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    webHandoff: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    revokeSession: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    revokeAllSessions: vi.fn(async () => ({ revoked: 0 })),
    bootstrap: vi.fn(async (): Promise<{ readonly ok: true; readonly value: BootstrapPayload }> => ({
      ok: true,
      value: {
        userId: "alice",
        serversRepo: { name: "s", remote: "https://r/s", token: "t", expiresAt: "2027-01-01T00:00:00.000Z", commit: "abc123" },
        skillsRepo: { name: "k", remote: "https://r/k", token: "t", expiresAt: "2027-01-01T00:00:00.000Z" },
        servers: [
          {
            name: "github",
            url: "https://github.example/mcp",
            status: "ready",
            hasHeaders: false,
            updatedAt: "2026-12-10T00:00:00.000Z",
          },
          {
            name: "linear",
            url: "https://linear.example/mcp",
            status: "ready",
            hasHeaders: false,
            updatedAt: "2026-12-10T00:00:00.000Z",
          },
        ],
        workspaces: [
          { name: "notes", repo: "w-notes", remote: "https://r/notes", token: "t", expiresAt: "2027-01-01T00:00:00.000Z", createdAt: "2026-12-10T00:00:00.000Z" },
          { name: "secrets-work", repo: "w-sw", remote: "https://r/sw", token: "t", expiresAt: "2027-01-01T00:00:00.000Z", createdAt: "2026-12-10T00:00:00.000Z" },
        ],
      },
    })),
    listServers: vi.fn(async () => ({
      servers: [
        { name: "github", url: "https://github.example/mcp", status: "ready" as const, hasHeaders: false, updatedAt: "2026-12-10T00:00:00.000Z" },
        { name: "linear", url: "https://linear.example/mcp", status: "ready" as const, hasHeaders: false, updatedAt: "2026-12-10T00:00:00.000Z" },
      ],
      lastSync: null,
    })),
    upsertServer: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    deleteServer: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    setServerOAuthClient: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    prepareServerSignIn: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    getOAuthFlowStatus: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    openOAuthFlow: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    completeOAuthFlow: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    syncNow: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    enqueueSync: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    getSyncOperation: vi.fn(async () => ({ status: "not_found" as const })),
    listWorkspaces: vi.fn(async (): Promise<{ readonly ok: true; readonly value: WorkspaceRepoInfo[] }> => ({
      ok: true,
      value: [
        { name: "notes", repo: "w-notes", remote: "https://r/notes", token: "t", expiresAt: "2027-01-01T00:00:00.000Z", createdAt: "2026-12-10T00:00:00.000Z", fileCount: 1 },
        { name: "secrets-work", repo: "w-sw", remote: "https://r/sw", token: "t", expiresAt: "2027-01-01T00:00:00.000Z", createdAt: "2026-12-10T00:00:00.000Z", fileCount: 1 },
      ],
    })),
    ensureWorkspace: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    deleteWorkspace: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    repoFiles: vi.fn(async (_userId: string, action: RepoFileAction): Promise<{ readonly ok: true; readonly value: RepoFileActionResult }> => {
      if (action.scope === "skills" && action.op === "list") {
        return {
          ok: true,
          value: {
            repo: "skills",
            commit: null,
            skills: [
              {
                id: "triage",
                name: "triage",
                entryPath: "triage/SKILL.md",
                dir: "triage",
                tags: [],
                description: "Triage issues",
                frontmatter: { name: "triage", description: "Triage issues" },
                files: [{ path: "triage/SKILL.md", size: 42, isBinary: false, sha256: "a".repeat(64) }],
              },
              {
                id: "deploy",
                name: "deploy",
                entryPath: "deploy/SKILL.md",
                dir: "deploy",
                tags: [],
                description: "Deploy prod",
                frontmatter: { name: "deploy", description: "Deploy prod" },
                files: [{ path: "deploy/SKILL.md", size: 42, isBinary: false, sha256: "b".repeat(64) }],
              },
            ],
            files: [
              { path: "triage/SKILL.md", size: 42, isBinary: false, sha256: "a".repeat(64) },
              { path: "deploy/SKILL.md", size: 42, isBinary: false, sha256: "b".repeat(64) },
            ],
            commits: [],
          },
        };
      }
      if (action.scope === "skills" && action.op === "read") {
        return {
          ok: true,
          value: { path: action.path, content: "# skill", isBinary: false, size: 7, sha256: "a".repeat(64), commit: null },
        };
      }
      if (action.scope === "workspace" && action.op === "tree") {
        return {
          ok: true,
          value: {
            workspace: action.workspace,
            repo: `w-${action.workspace}`,
            commit: null,
            files: [{ path: "README.md", size: 10, isBinary: false, sha256: "c".repeat(64) }],
            commits: [],
          },
        };
      }
      return {
        ok: true,
        value: { path: "README.md", content: "hello", isBinary: false, size: 5, sha256: "c".repeat(64), commit: null },
      };
    }),
    agents: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    providers: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    invokeTool: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    listAuditCalls: vi.fn(async () => ({ calls: [] })),
    getAuditCall: vi.fn(async () => ({ ok: false as const, status: 404, error: "unused" })),
    queryToolCatalog: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
  };

  return { adminWebToken, clientToken, stub };
}

describe("dynamic /access scoping (servers, skills, workspaces)", () => {
  it("parses and validates UpdateSessionScopeInput and skill/workspace helpers", () => {
    expect(
      parseUpdateSessionScopeInput({
        allowedServers: ["github", "github"],
        allowedSkills: ["triage"],
        allowedWorkspaces: null,
      }),
    ).toEqual({
      allowedServers: ["github"],
      allowedSkills: ["triage"],
      allowedWorkspaces: null,
    });
    expect(extractSkillNameFromPath("triage/SKILL.md")).toBe("triage");
    expect(extractSkillNameFromPath("README.md")).toBeNull();
    expect(isSkillAllowed(["triage"], "triage")).toBe(true);
    expect(isSkillAllowed(["triage"], "deploy")).toBe(false);
    expect(isSkillPathAllowed(["triage"], "triage/SKILL.md")).toBe(true);
    expect(isSkillPathAllowed(["triage"], "deploy/SKILL.md")).toBe(false);
    expect(isWorkspaceAllowed(["notes"], "notes")).toBe(true);
    expect(isWorkspaceAllowed(["notes"], "secrets-work")).toBe(false);
  });

  it("dynamically scopes and unscopes a session via PATCH /api/sessions/:deviceId and enforces across REST & MCP", async () => {
    const { adminWebToken, clientToken, stub } = makeScopedHarness();

    const patchRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions/dev-agent", {
        method: "PATCH",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${adminWebToken}`,
          Origin: "https://alice.mcpfs.xyz",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          allowedServers: ["github"],
          allowedSkills: ["triage"],
          allowedWorkspaces: ["notes"],
        }),
      }),
      {},
      () => stub,
    );
    expect(patchRes.status).toBe(200);
    const patchBody = await readJson<{ session: PublicSessionInfo }>(patchRes);
    expect(patchBody.session.allowedServers).toEqual(["github"]);
    expect(patchBody.session.allowedSkills).toEqual(["triage"]);
    expect(patchBody.session.allowedWorkspaces).toEqual(["notes"]);

    // Prevent current web session from locking itself out
    const selfRestrict = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions/web-admin", {
        method: "PATCH",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${adminWebToken}`,
          Origin: "https://alice.mcpfs.xyz",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ allowedServers: ["github"] }),
      }),
      {},
      () => stub,
    );
    expect(selfRestrict.status).toBe(400);

    // Scoped client cannot widen its own scope
    const escalate = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions/dev-agent", {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${clientToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ allowedServers: null }),
      }),
      {},
      () => stub,
    );
    expect(escalate.status).toBe(403);

    // REST enforcement: servers, skills, workspaces, bootstrap
    const serversRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/servers", {
        headers: { Authorization: `Bearer ${clientToken}` },
      }),
      {},
      () => stub,
    );
    const serversBody = await readJson<{ servers: { name: string }[] }>(serversRes);
    expect(serversBody.servers.map((s) => s.name)).toEqual(["github"]);

    const skillsRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/skills", {
        headers: { Authorization: `Bearer ${clientToken}` },
      }),
      {},
      () => stub,
    );
    const skillsBody = await readJson<{ skills: { name: string }[]; files: { path: string }[] }>(
      skillsRes,
    );
    expect(skillsBody.skills.map((s) => s.name)).toEqual(["triage"]);
    expect(skillsBody.files.map((f) => f.path)).toEqual(["triage/SKILL.md"]);

    const forbiddenSkillRead = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/skills/file?path=deploy/SKILL.md", {
        headers: { Authorization: `Bearer ${clientToken}` },
      }),
      {},
      () => stub,
    );
    expect(forbiddenSkillRead.status).toBe(403);

    const wsListRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/workspaces", {
        headers: { Authorization: `Bearer ${clientToken}` },
      }),
      {},
      () => stub,
    );
    const wsListBody = await readJson<{ workspaces: { name: string }[] }>(wsListRes);
    expect(wsListBody.workspaces.map((w) => w.name)).toEqual(["notes"]);

    const forbiddenWsTree = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/workspaces/secrets-work/tree", {
        headers: { Authorization: `Bearer ${clientToken}` },
      }),
      {},
      () => stub,
    );
    expect(forbiddenWsTree.status).toBe(403);

    const bootRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/bootstrap", {
        headers: { Authorization: `Bearer ${clientToken}` },
      }),
      {},
      () => stub,
    );
    const bootBody = await readJson<{ servers: { name: string }[]; workspaces: { name: string }[] }>(
      bootRes,
    );
    expect(bootBody.servers.map((s) => s.name)).toEqual(["github"]);
    expect(bootBody.workspaces.map((w) => w.name)).toEqual(["notes"]);

    // MCP enforcement: skills/list and resources/read
    const mcpSkillsList = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${clientToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "skills/list", params: {} }),
      }),
      {},
      () => stub,
    );
    const mcpSkillsJson = await readJson<{ result: { skills: { uri: string }[] } }>(mcpSkillsList);
    expect(mcpSkillsJson.result.skills.map((s) => s.uri)).toEqual(["file:///skills/triage/SKILL.md"]);

    const mcpDeniedRead = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${clientToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "resources/read",
          params: { uri: "file:///workspaces/secrets-work/README.md" },
        }),
      }),
      {},
      () => stub,
    );
    const mcpDeniedJson = await readJson<{ error?: { code: number } }>(mcpDeniedRead);
    expect(mcpDeniedJson.error?.code).toBe(-32002);

    // MCP tools/call list_workspaces MUST filter by allowedWorkspaces too!
    const mcpWsList = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${clientToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_workspaces", arguments: {} },
        }),
      }),
      {},
      () => stub,
    );
    const mcpWsJson = await readJson<{
      result: { structuredContent?: { workspaces?: Array<{ name: string }> } };
    }>(mcpWsList);
    expect(mcpWsJson.result.structuredContent?.workspaces?.map((w) => w.name)).toEqual(["notes"]);

    // Admin widens dev-agent back to full access (null)
    const widenRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/sessions/dev-agent", {
        method: "PATCH",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${adminWebToken}`,
          Origin: "https://alice.mcpfs.xyz",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          allowedServers: null,
          allowedSkills: null,
          allowedWorkspaces: null,
        }),
      }),
      {},
      () => stub,
    );
    expect(widenRes.status).toBe(200);
    const widenBody = await readJson<{ session: PublicSessionInfo }>(widenRes);
    expect(widenBody.session.allowedServers).toBeUndefined();
    expect(widenBody.session.allowedSkills).toBeUndefined();
    expect(widenBody.session.allowedWorkspaces).toBeUndefined();
  });

  it("filters WebSocket events by allowedSkills & allowedWorkspaces and updates live sockets on scope narrowing", () => {
    const req = buildInternalEventsRequest({
      origin: "https://alice.mcpfs.xyz",
      deviceId: "dev-1",
      authMode: "device-token",
      allowedSkills: ["triage"],
      allowedWorkspaces: ["notes"],
      topics: ["resources", "workspaces", "sessions", "agents", "servers"],
    });
    expect(req.headers.get(WS_INTERNAL_ALLOWED_SKILLS_HEADER)).toBe('["triage"]');
    expect(req.headers.get(WS_INTERNAL_ALLOWED_WORKSPACES_HEADER)).toBe('["notes"]');

    const scopedAttachment: WsEventAttachment = {
      v: 1,
      deviceId: "dev-1",
      authMode: "device-token",
      allowedSkills: ["triage"],
      allowedWorkspaces: ["notes"],
      topics: ["resources", "workspaces", "sessions", "agents", "servers"],
      connectedAt: "2026-12-10T00:00:00Z",
    };

    // Session/agent admin events MUST be blocked even when allowedServers is undefined!
    expect(
      canDeliverEventToAttachment(
        { type: "session.changed", topic: "sessions", at: "t", deviceId: "d", effect: "created" },
        scopedAttachment,
      ),
    ).toBe(false);
    expect(
      canDeliverEventToAttachment(
        { type: "agent.changed", topic: "agents", at: "t", agentId: "a", effect: "created" },
        scopedAttachment,
      ),
    ).toBe(false);

    // Workspace events filtered by allowedWorkspaces
    expect(
      canDeliverEventToAttachment(
        { type: "workspace.changed", topic: "workspaces", at: "t", workspace: "notes", effect: "created" },
        scopedAttachment,
      ),
    ).toBe(true);
    expect(
      canDeliverEventToAttachment(
        { type: "workspace.changed", topic: "workspaces", at: "t", workspace: "secrets-work", effect: "created" },
        scopedAttachment,
      ),
    ).toBe(false);

    // Resource events filtered by allowedSkills & allowedWorkspaces
    expect(
      canDeliverEventToAttachment(
        {
          type: "resource.changed",
          topic: "resources",
          at: "t",
          scope: "skills",
          path: "triage/SKILL.md",
          uri: "file:///skills/triage/SKILL.md",
          effect: "updated",
          commit: "abc",
        },
        scopedAttachment,
      ),
    ).toBe(true);
    expect(
      canDeliverEventToAttachment(
        {
          type: "resource.changed",
          topic: "resources",
          at: "t",
          scope: "skills",
          path: "deploy/SKILL.md",
          uri: "file:///skills/deploy/SKILL.md",
          effect: "updated",
          commit: "abc",
        },
        scopedAttachment,
      ),
    ).toBe(false);
    expect(
      canDeliverEventToAttachment(
        {
          type: "resource.changed",
          topic: "resources",
          at: "t",
          scope: "workspace",
          workspace: "secrets-work",
          path: "plan.md",
          uri: "file:///workspaces/secrets-work/plan.md",
          effect: "updated",
          commit: "abc",
        },
        scopedAttachment,
      ),
    ).toBe(false);

    // Live scope narrowing updates active WebSocket attachments immediately!
    let attachment: unknown = {
      v: 1,
      deviceId: "dev-1",
      authMode: "device-token",
      topics: ["workspaces", "resources"],
      connectedAt: "2026-12-10T00:00:00Z",
    };
    const sent: string[] = [];
    const fakeWs = {
      deserializeAttachment: () => attachment,
      serializeAttachment: (next: unknown) => {
        attachment = next;
      },
      send: (msg: string) => sent.push(msg),
    } as unknown as WebSocket;
    const ctx: WebSocketHostContext = {
      acceptWebSocket: () => {},
      getWebSockets: () => [fakeWs],
    };

    expect(
      updateDeviceWebSocketScopes(ctx, "dev-1", {
        allowedWorkspaces: ["notes"],
        allowedSkills: ["triage"],
      }),
    ).toBe(1);

    expect(
      broadcastAccountEvent(ctx, {
        type: "workspace.changed",
        topic: "workspaces",
        at: "t",
        workspace: "secrets-work",
        effect: "created",
      }),
    ).toBe(0);
    expect(
      broadcastAccountEvent(ctx, {
        type: "workspace.changed",
        topic: "workspaces",
        at: "t",
        workspace: "notes",
        effect: "created",
      }),
    ).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it("enforces path-based allowedSkills scoping on REST /api/skills routes against crafted frontmatter names", async () => {
    const scopedToken = generateDeviceToken("alice");
    const triageEntry = { path: "triage/SKILL.md", size: 42, isBinary: false, sha256: "a".repeat(64) };
    const nestedEntry = { path: "triage/sub-helper/SKILL.md", size: 51, isBinary: false, sha256: "b".repeat(64) };
    const spoofedEntry = { path: "hidden/triage/SKILL.md", size: 60, isBinary: false, sha256: "c".repeat(64) };
    const hiddenNestedFile = { path: "hidden/secret.txt", size: 12, isBinary: false, sha256: "d".repeat(64) };
    const deployEntry = { path: "deploy/SKILL.md", size: 30, isBinary: false, sha256: "e".repeat(64) };

    const repoFiles = vi.fn(
      async (
        _userId: string,
        action: RepoFileAction,
      ): Promise<{ readonly ok: true; readonly value: RepoFileActionResult }> => {
        if (action.scope === "skills" && action.op === "list") {
          return {
            ok: true,
            value: {
              repo: "u-alice-skills",
              commit: "1".repeat(40),
              files: [triageEntry, nestedEntry, spoofedEntry, hiddenNestedFile, deployEntry],
              commits: [
                {
                  oid: "1".repeat(40),
                  shortOid: "1111111",
                  message: "Update hidden/triage/SKILL.md",
                  author: "alice",
                  timestamp: Date.UTC(2026, 4, 10, 12, 0, 0),
                },
              ],
              skills: [
                {
                  id: "triage",
                  name: "triage",
                  description: "Allowed top-level skill",
                  entryPath: triageEntry.path,
                  dir: "triage",
                  tags: [],
                  files: [triageEntry, hiddenNestedFile],
                  frontmatter: { name: "triage", description: "Allowed top-level skill" },
                },
                {
                  id: "triage/sub-helper",
                  name: "sub-helper",
                  description: "Allowed nested skill under triage/",
                  entryPath: nestedEntry.path,
                  dir: "triage/sub-helper",
                  tags: [],
                  files: [nestedEntry],
                  frontmatter: { name: "sub-helper", description: "Allowed nested skill under triage/" },
                },
                {
                  id: "hidden/triage",
                  name: "triage",
                  description: "Disallowed path claiming allowed frontmatter name",
                  entryPath: spoofedEntry.path,
                  dir: "hidden/triage",
                  tags: [],
                  files: [spoofedEntry],
                  frontmatter: { name: "triage", description: "Disallowed path claiming allowed frontmatter name" },
                },
                {
                  id: "deploy",
                  name: "deploy",
                  description: "Unrelated disallowed skill",
                  entryPath: deployEntry.path,
                  dir: "deploy",
                  tags: [],
                  files: [deployEntry],
                  frontmatter: { name: "deploy", description: "Unrelated disallowed skill" },
                },
              ],
            },
          };
        }
        if (action.scope === "skills" && action.op === "read") {
          return {
            ok: true,
            value: {
              path: action.path,
              size: 10,
              isBinary: false,
              content: "# Sub Helper\n",
              sha256: "b".repeat(64),
              commit: "1".repeat(40),
            },
          };
        }
        if (action.scope === "skills" && action.op === "history") {
          return {
            ok: true,
            value: {
              path: action.path,
              commit: "1".repeat(40),
              commits: [],
            },
          };
        }
        throw new Error(`Unexpected repoFiles action: ${JSON.stringify(action)}`);
      },
    );

    const { stub: baseStub } = makeScopedHarness();
    const stub: AccountStub = {
      ...baseStub,
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === scopedToken
          ? {
              deviceId: "dev-scoped",
              deviceName: "Scoped Agent",
              userId: "alice",
              allowedSkills: ["triage"],
            }
          : null,
      ),
      repoFiles,
    };

    // 1. GET /api/skills authorizes by repository path, filters nested files, and suppresses repo-wide commits
    const listRes = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/skills", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(listRes.status).toBe(200);
    const listBody = await readJson<{
      skills: Array<{ entryPath: string; name: string; files: Array<{ path: string }> }>;
      files: Array<{ path: string }>;
      commits: unknown[];
    }>(listRes);
    expect(listBody.skills.map((s) => s.entryPath)).toEqual([
      "triage/SKILL.md",
      "triage/sub-helper/SKILL.md",
    ]);
    expect(listBody.skills[0]?.files.map((f) => f.path)).toEqual(["triage/SKILL.md"]);
    expect(listBody.files.map((f) => f.path)).toEqual([
      "triage/SKILL.md",
      "triage/sub-helper/SKILL.md",
    ]);
    expect(listBody.commits).toEqual([]);
    expect(JSON.stringify(listBody)).not.toContain("hidden/");
    expect(JSON.stringify(listBody)).not.toContain("deploy/");

    // 2. Scoped session cannot read file or history of disallowed spoofed path, nor traverse out of allowed dir
    repoFiles.mockClear();
    const deniedFile = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/skills/file?path=hidden/triage/SKILL.md", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(deniedFile.status).toBe(403);

    const deniedHistory = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/skills/history?path=hidden/triage/SKILL.md", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(deniedHistory.status).toBe(403);

    const traversalFile = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/skills/file?path=triage/../hidden/triage/SKILL.md", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(traversalFile.status).toBe(400);
    expect(repoFiles).not.toHaveBeenCalled();

    // 3. Allowed nested skill path succeeds on both /api/skills/file and /api/skills/history
    const allowedNestedFile = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/skills/file?path=triage/sub-helper/SKILL.md", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(allowedNestedFile.status).toBe(200);

    const allowedNestedHistory = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/skills/history?path=triage/sub-helper/SKILL.md", {
        headers: { Authorization: `Bearer ${scopedToken}` },
      }),
      {},
      () => stub,
    );
    expect(allowedNestedHistory.status).toBe(200);
  });
});
