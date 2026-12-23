import { afterEach, describe, expect, it, vi } from "vitest";
import { handleWorkerRequest, type AccountStub } from "../../src/index.js";
import { McpHttpClient } from "../../src/mcp-client.js";
import { generateDeviceToken } from "../../src/secrets.js";

// Exercise the production upstream client against the production HTTP route. Only
// account persistence is replaced: every mutation stays in these disposable Maps.
function fixture() {
  const token = generateDeviceToken("alice");
  const skills = new Map<string, string>();
  const workspace = new Map<string, string>();
  const methods: string[] = [];
  const externalFetch = vi.fn(() => { throw new Error("No external fetch is allowed"); });
  vi.stubGlobal("fetch", externalFetch);
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected account operation"); };
  const repoFiles = vi.fn<AccountStub["repoFiles"]>(async (userId, action) => {
    expect(userId).toBe("alice");
    if (action.scope !== "skills" && action.scope !== "workspace") throw new Error("Unexpected scope");
    if (action.scope === "workspace") expect(action.workspace).toBe("notes");
    const files = action.scope === "skills" ? skills : workspace;
    const commit = "d".repeat(40); // Synthetic Git identifier, not a real repository.
    if (action.op === "write") {
      if (action.input.precondition?.mode === "if_match" && action.input.precondition.expectedRevision === "stale") {
        return { ok: false, status: 412, error: "Synthetic revision conflict", errorCode: "precondition_failed", extra: { currentRevision: "synthetic-current" } };
      }
      files.set(action.input.path, action.input.content);
      return { ok: true, value: { path: action.input.path, size: new TextEncoder().encode(action.input.content).length, commit, changed: true } };
    }
    if (action.op === "read") {
      const content = files.get(action.path);
      if (content === undefined) return { ok: false, status: 404, error: "Synthetic file missing", errorCode: "file_not_found" };
      return { ok: true, value: { path: action.path, size: new TextEncoder().encode(content).length, content, isBinary: false, commit } };
    }
    if (action.op === "delete") {
      const changed = files.delete(action.path);
      return { ok: true, value: { path: action.path, deletedFiles: changed ? [action.path] : [], changed, commit } };
    }
    throw new Error(`Unexpected fixture operation: ${action.op}`);
  });
  const stub: AccountStub = {
    login: unexpected,
    verifyDeviceToken: async (candidate) => candidate === token ? { userId: "alice", deviceId: "synthetic-client", deviceName: "integration" } : null,
    listSessions: unexpected, mcpOAuthCode: unexpected, webHandoff: unexpected,
    revokeSession: unexpected, revokeAllSessions: unexpected, bootstrap: unexpected,
    listServers: unexpected, upsertServer: unexpected, deleteServer: unexpected,
    setServerOAuthClient: unexpected, prepareServerSignIn: unexpected,
    getOAuthFlowStatus: unexpected, openOAuthFlow: unexpected, completeOAuthFlow: unexpected,
    syncNow: unexpected, enqueueSync: unexpected, getSyncOperation: unexpected,
    listWorkspaces: unexpected, ensureWorkspace: unexpected, deleteWorkspace: unexpected,
    repoFiles, agents: unexpected, providers: unexpected, invokeTool: unexpected,
    listAuditCalls: unexpected, getAuditCall: unexpected, queryToolCatalog: unexpected,
  };
  const client = new McpHttpClient("https://alice.mcpfs.xyz/mcp", { Authorization: `Bearer ${token}` }, async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe("https://alice.mcpfs.xyz/mcp");
    expect(request.method).toBe("POST");
    methods.push((await request.clone().json() as { method: string }).method);
    return handleWorkerRequest(request, {}, (userId) => {
      expect(userId).toBe("alice");
      return stub;
    });
  });
  return { client, skills, workspace, methods, repoFiles, externalFetch };
}

afterEach(() => vi.unstubAllGlobals());

describe("native client interoperates with skills/workspaces /mcp tools", () => {
  it("discovers additive tools and round-trips both file families through actual /mcp", async () => {
    const { client, methods, skills, workspace, externalFetch } = fixture();
    const tools = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      "list_workspaces", "create_workspace", "search_tools", "call_tool", "run_code",
      "mcpfs_skills_write", "mcpfs_skills_read", "mcpfs_skills_delete",
      "mcpfs_workspaces_write", "mcpfs_workspaces_read", "mcpfs_workspaces_delete_file",
    ]));
    for (const [prefix, args, files, deletion] of [
      ["mcpfs_skills", { path: "example/SKILL.md" }, skills, "mcpfs_skills_delete"],
      ["mcpfs_workspaces", { name: "notes", path: "example.md" }, workspace, "mcpfs_workspaces_delete_file"],
    ] as const) {
      const content = "Synthetic native client round-trip ✓";
      const saved = await client.callTool(`${prefix}_write`, { ...args, content, ifNoneMatch: "*" });
      expect(saved.isError).not.toBe(true);
      expect(saved.structuredContent).toMatchObject({ path: args.path, changed: true });
      expect(files.get(args.path)).toBe(content);
      const read = await client.callTool(`${prefix}_read`, args);
      expect(read.isError).not.toBe(true);
      expect(read.structuredContent).toMatchObject({ path: args.path, content });
      expect(read.content).toEqual([{ type: "text", text: JSON.stringify(read.structuredContent) }]);
      expect((await client.callTool(deletion, args)).structuredContent).toMatchObject({ deletedFiles: [args.path], changed: true });
      expect(files.has(args.path)).toBe(false);
      const missing = await client.callTool(`${prefix}_read`, args);
      expect(missing.isError).toBe(true);
      expect(missing.structuredContent).toMatchObject({ status: 404, code: "file_not_found" });
    }
    expect(methods.slice(0, 3)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(methods.filter((method) => method === "tools/call")).toHaveLength(8);
    expect(externalFetch).not.toHaveBeenCalled();
  });

  it("preserves tool-error envelopes and conflict metadata without mutating fixture data", async () => {
    const { client, skills, repoFiles, externalFetch } = fixture();
    const result = await client.callTool("mcpfs_skills_write", { path: "example/SKILL.md", content: "synthetic", ifMatch: "stale" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ error: "Synthetic revision conflict", status: 412, code: "precondition_failed", currentRevision: "synthetic-current" });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent) }]);
    expect(repoFiles).toHaveBeenCalledOnce();
    expect(skills.size).toBe(0);
    expect(externalFetch).not.toHaveBeenCalled();
  });
});
