import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {}, RpcTarget: class {}, WorkerEntrypoint: class {},
}));

import { handleWorkerRequest, type AccountStub } from "../../src/index";
import { generateDeviceToken } from "../../src/secrets";
import { NATIVE_FILE_TOOLS } from "../../src/account/mcp/native-file-tools";
import type { RepoFileActionResult } from "../../src/types";

const origin = "https://alice.mcpfs.xyz";
const commit = "a".repeat(40);
const file: RepoFileActionResult = { path: "guide/SKILL.md", size: 5, isBinary: false, content: "hello", commit };

function fixture(scopes: Record<string, unknown> = {}) {
  const token = generateDeviceToken("alice");
  const workspace = { name: "notes", repo: "u-alice-ws-notes", remote: "https://git.example/notes.git", token: "private-git-token", expiresAt: "2030-01-01T00:00:00Z" };
  const repoFiles = vi.fn<AccountStub["repoFiles"]>(async () => ({ ok: true, value: file }));
  const listWorkspaces = vi.fn<AccountStub["listWorkspaces"]>(async () => ({ ok: true, value: [workspace] }));
  const ensureWorkspace = vi.fn<AccountStub["ensureWorkspace"]>(async () => ({ ok: true, value: { ...workspace, created: true } }));
  const deleteWorkspace = vi.fn<AccountStub["deleteWorkspace"]>(async () => ({ ok: true, value: { deleted: true } }));
  const methods: Partial<AccountStub> = {
    verifyDeviceToken: vi.fn(async (candidate) => candidate === token ? { deviceId: "test-device", deviceName: "test", userId: "alice", ...scopes } : null),
    repoFiles, listWorkspaces, ensureWorkspace, deleteWorkspace,
  };
  const stub = new Proxy(methods, { get(target, key) {
    if (key in target) return Reflect.get(target, key);
    return () => { throw new Error(`Unexpected account call: ${String(key)}`); };
  } }) as AccountStub;
  async function rpc(method: string, params = {}, host = origin, authenticated = true) {
    const response = await handleWorkerRequest(new Request(`${host}/mcp`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(authenticated ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
    }), {}, () => stub);
    return { status: response.status, body: await response.json() as any };
  }
  return { rpc, call: (name: string, args = {}) => rpc("tools/call", { name, arguments: args }), repoFiles, listWorkspaces, ensureWorkspace, deleteWorkspace };
}

describe("native skills/workspaces tool facade through POST /mcp", () => {
  it("discovers all schemas while preserving existing tools", async () => {
    const f = fixture();
    const { body } = await f.rpc("tools/list");
    const names = body.result.tools.map((tool: any) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["list_workspaces", "create_workspace", "call_tool", ...NATIVE_FILE_TOOLS.map((tool) => tool.name)]));
    expect(new Set(names).size).toBe(names.length);
    expect(NATIVE_FILE_TOOLS).toHaveLength(16);
    for (const tool of NATIVE_FILE_TOOLS) expect(body.result.tools).toContainEqual(tool);
  });

  it.each([
    ["mcpfs_skills_list", {}, { scope: "skills", op: "list" }],
    ["mcpfs_skills_read", { path: "guide/SKILL.md", at: commit, commit: "b".repeat(40) }, { scope: "skills", op: "read", path: "guide/SKILL.md", at: commit }],
    ["mcpfs_skills_history", { path: "guide/SKILL.md", commit }, { scope: "skills", op: "history", path: "guide/SKILL.md", commitHint: commit }],
    ["mcpfs_skills_write", { path: "guide/SKILL.md", content: "hello", ifNoneMatch: "*" }, { scope: "skills", op: "write", input: { path: "guide/SKILL.md", content: "hello", precondition: { mode: "if_none_match" } } }],
    ["mcpfs_skills_delete", { path: "guide/SKILL.md", message: "remove" }, { scope: "skills", op: "delete", path: "guide/SKILL.md", message: "remove" }],
    ["mcpfs_skills_import", { url: "https://git.example/skills.git", subpath: "guide" }, { scope: "skills", op: "import", input: { url: "https://git.example/skills.git", subpath: "guide" } }],
    ["mcpfs_workspaces_tree", { name: "notes", branch: "topic/test" }, { scope: "workspace", workspace: "notes", op: "tree", branch: "topic/test" }],
    ["mcpfs_workspaces_read", { name: "notes", path: "note.md", branch: "topic/test", at: commit }, { scope: "workspace", workspace: "notes", op: "read", path: "note.md", branch: "topic/test", at: commit }],
    ["mcpfs_workspaces_history", { name: "notes", path: "note.md", commit }, { scope: "workspace", workspace: "notes", op: "history", path: "note.md", commitHint: commit }],
    ["mcpfs_workspaces_write", { name: "notes", path: "note.md", content: "hello", ifMatch: "revision" }, { scope: "workspace", workspace: "notes", op: "write", input: { path: "note.md", content: "hello", precondition: { mode: "if_match", expectedRevision: "revision" } } }],
    ["mcpfs_workspaces_delete_file", { name: "notes", path: "note.md" }, { scope: "workspace", workspace: "notes", op: "delete", path: "note.md" }],
    ["mcpfs_workspaces_import", { url: "https://git.example/notes.git", name: "notes" }, { scope: "workspace", workspace: "notes", op: "import", input: { url: "https://git.example/notes.git", name: "notes" } }],
    ["mcpfs_workspaces_export", { name: "notes", access: "read", ttlSeconds: 300 }, { scope: "workspace", workspace: "notes", op: "export", input: { access: "read", ttlSeconds: 300 } }],
  ])("dispatches %s using the authenticated account operation", async (name, args, action) => {
    const f = fixture();
    const { status, body } = await f.call(name as string, args);
    expect(status).toBe(200);
    expect(body).toEqual({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: JSON.stringify(file) }], structuredContent: file } });
    expect(f.repoFiles).toHaveBeenCalledExactlyOnceWith("alice", action, origin);
  });

  it("redacts credentials and deliberately recreates only on the explicit create tool", async () => {
    const f = fixture();
    expect(JSON.stringify((await f.call("mcpfs_workspaces_list")).body)).not.toContain("private-git-token");
    expect(f.listWorkspaces).toHaveBeenCalledExactlyOnceWith("alice", { includeTokens: false, includeSummaries: true });
    expect(JSON.stringify((await f.call("mcpfs_workspaces_create", { name: "notes" })).body)).not.toContain("private-git-token");
    expect(f.ensureWorkspace).toHaveBeenCalledExactlyOnceWith("alice", "notes", { allowRecreateDeleted: true });
    await f.call("mcpfs_workspaces_delete", { name: "notes" });
    expect(f.deleteWorkspace).toHaveBeenCalledExactlyOnceWith("notes");
  });

  it("confines reads and denies every mutation even for server-only scoping", async () => {
    const f = fixture({ allowedServers: ["linear"], allowedSkills: ["guide"], allowedWorkspaces: ["notes"] });
    for (const [name, args] of [
      ["mcpfs_skills_read", { path: "other/SKILL.md" }],
      ["mcpfs_skills_history", { path: "other/SKILL.md" }],
      ["mcpfs_workspaces_tree", { name: "other" }],
      ["mcpfs_workspaces_read", { name: "other", path: "note.md" }],
      ["mcpfs_workspaces_history", { name: "other", path: "note.md" }],
    ] as const) expect((await f.call(name, args)).body.result).toMatchObject({ isError: true, structuredContent: { status: 403 } });
    for (const tool of NATIVE_FILE_TOOLS.filter((tool) => /_(write|delete|delete_file|import|export|create)$/.test(tool.name))) {
      expect((await f.call(tool.name)).body.result).toMatchObject({ isError: true, structuredContent: { status: 403, code: "scoped_device_forbidden" } });
    }
    expect(f.repoFiles).not.toHaveBeenCalled();
    expect(f.ensureWorkspace).not.toHaveBeenCalled();
    expect(f.deleteWorkspace).not.toHaveBeenCalled();
    const serverOnly = fixture({ allowedServers: [] });
    expect((await serverOnly.call("mcpfs_skills_write", { path: "guide/SKILL.md", content: "x" })).body.result.isError).toBe(true);
    expect(serverOnly.repoFiles).not.toHaveBeenCalled();
  });

  it("filters lists with the existing skill and workspace allowlists", async () => {
    const f = fixture({ allowedSkills: ["guide"], allowedWorkspaces: [] });
    const files = ["guide/SKILL.md", "other/SKILL.md"].map((path) => ({ path, size: 1, isBinary: false }));
    const skills = ["guide", "other"].map((name) => ({ id: name, name, description: name, entryPath: `${name}/SKILL.md`, dir: name, tags: [], files: files.filter((file) => file.path.startsWith(name)) }));
    f.repoFiles.mockResolvedValue({ ok: true, value: { repo: "skills", commit, skills, files, commits: [] } });
    expect((await f.call("mcpfs_skills_list")).body.result.structuredContent).toMatchObject({ skills: [skills[0]], files: [files[0]] });
    expect((await f.call("mcpfs_workspaces_list")).body.result.structuredContent).toEqual({ workspaces: [] });
  });

  it("uses repository paths, not author-controlled frontmatter names, for skill visibility", async () => {
    const f = fixture({ allowedSkills: ["guide"] });
    const visible = { path: "guide/SKILL.md", size: 1, isBinary: false };
    const hidden = { path: "hidden/SKILL.md", size: 1, isBinary: false };
    f.repoFiles.mockResolvedValue({ ok: true, value: {
      repo: "skills", commit,
      commits: [{ oid: commit, shortOid: "aaaaaaa", message: "change hidden/SKILL.md", author: "test", timestamp: 1 }],
      files: [visible, hidden],
      skills: [
        { id: "visible", name: "Display name", description: "visible", entryPath: visible.path, dir: "guide", tags: [], files: [visible, hidden] },
        { id: "hidden", name: "guide", description: "hidden", entryPath: hidden.path, dir: "hidden", tags: [], files: [hidden] },
      ],
    } });
    const { body } = await f.call("mcpfs_skills_list");
    expect(body.result.structuredContent.skills).toEqual([
      { id: "visible", name: "Display name", description: "visible", entryPath: visible.path, dir: "guide", tags: [], files: [visible] },
    ]);
    expect(body.result.structuredContent.files).toEqual([visible]);
    expect(body.result.structuredContent.commits).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("hidden");
  });

  it.each([
    ["mcpfs_skills_read", { path: "../guide/SKILL.md" }],
    ["mcpfs_skills_read", { path: "guide/SKILL.md", at: "not-a-commit" }],
    ["mcpfs_workspaces_tree", { name: "notes", branch: "../main" }],
    ["mcpfs_workspaces_read", { name: "../notes", path: "note.md" }],
    ["mcpfs_workspaces_write", { name: "notes", path: "note.md", content: "hello", ifMatch: "revision", ifNoneMatch: "*" }],
    ["mcpfs_skills_write", { path: "guide/SKILL.md", content: 7 }],
    ["mcpfs_skills_list", { tenant: "bob" }],
  ])("rejects invalid %s input before repository effects", async (name, args) => {
    const f = fixture();
    expect((await f.call(name, args)).body.result).toMatchObject({ isError: true, structuredContent: { status: 400 } });
    expect(f.repoFiles).not.toHaveBeenCalled();
  });

  it.each([
    ["mcpfs_skills_delete", { path: "guide/" }, { scope: "skills", op: "delete", path: "guide/" }],
    ["mcpfs_workspaces_delete_file", { name: "visible", path: "notes/", branch: "qa/review" }, { scope: "workspace", workspace: "visible", op: "delete", path: "notes/", branch: "qa/review" }],
  ])("%s preserves explicit directory deletion markers", async (name, args, action) => {
    const f = fixture();
    const { body } = await f.call(name as string, args as Record<string, unknown>);
    expect(body.result.isError).not.toBe(true);
    expect(f.repoFiles).toHaveBeenCalledWith("alice", action, "https://alice.mcpfs.xyz");
  });

  const conditionalDeleteCases: readonly [string, Record<string, unknown>, Record<string, unknown>][] = [
    [
      "mcpfs_skills_delete",
      { path: "guide/SKILL.md", message: "remove safely", ifMatch: " sha256:abc123 " },
      { scope: "skills", op: "delete", path: "guide/SKILL.md", message: "remove safely", precondition: { mode: "if_match", expectedRevision: "sha256:abc123" } },
    ],
    [
      "mcpfs_workspaces_delete_file",
      { name: "notes", path: "note.md", branch: "qa/review", ifMatch: "sha256:def456" },
      { scope: "workspace", workspace: "notes", op: "delete", path: "note.md", message: undefined, branch: "qa/review", precondition: { mode: "if_match", expectedRevision: "sha256:def456" } },
    ],
  ];
  it.each(conditionalDeleteCases)("%s forwards optional ifMatch as an if_match delete precondition", async (name, args, action) => {
    const f = fixture();
    const { body } = await f.call(name, args);
    expect(body.result.isError).not.toBe(true);
    expect(f.repoFiles).toHaveBeenCalledExactlyOnceWith("alice", action, origin);
  });

  it("propagates 412 revision_mismatch and 409 operation_not_supported on conditional delete", async () => {
    const f = fixture();
    f.repoFiles.mockResolvedValueOnce({
      ok: false,
      status: 412,
      error: "ifMatch does not match current revision of guide/SKILL.md",
      errorCode: "revision_mismatch",
      extra: { currentRevision: "sha256:current" },
    });
    const mismatch = await f.call("mcpfs_skills_delete", { path: "guide/SKILL.md", ifMatch: "sha256:stale" });
    expect(mismatch.body.result).toMatchObject({
      isError: true,
      structuredContent: {
        status: 412,
        code: "revision_mismatch",
        currentRevision: "sha256:current",
      },
    });

    f.repoFiles.mockResolvedValueOnce({
      ok: false,
      status: 409,
      error: 'Deleting directory "subdir" is not supported',
      errorCode: "operation_not_supported",
    });
    const dirConflict = await f.call("mcpfs_workspaces_delete_file", { name: "notes", path: "subdir", ifMatch: "sha256:any" });
    expect(dirConflict.body.result).toMatchObject({
      isError: true,
      structuredContent: {
        status: 409,
        code: "operation_not_supported",
      },
    });
  });

  const invalidConditionalDeleteCases: readonly [string, Record<string, unknown>, string][] = [
    ["mcpfs_skills_delete", { path: "guide/", ifMatch: "sha256:abc" }, "invalid_path"],
    ["mcpfs_workspaces_delete_file", { name: "notes", path: "dir/", ifMatch: "sha256:abc" }, "invalid_path"],
    ["mcpfs_skills_delete", { path: "guide/SKILL.md", ifMatch: "" }, "invalid_if_match"],
    ["mcpfs_skills_delete", { path: "guide/SKILL.md", ifMatch: "   " }, "invalid_if_match"],
    ["mcpfs_workspaces_delete_file", { name: "notes", path: "note.md", ifMatch: 42 }, "invalid_if_match"],
    ["mcpfs_workspaces_delete_file", { name: "notes", path: "note.md", ifMatch: "a".repeat(129) }, "invalid_if_match"],
  ];
  it.each(invalidConditionalDeleteCases)("rejects invalid conditional delete %s before repository effects", async (name, args, expectedCode) => {
    const f = fixture();
    const { body } = await f.call(name, args);
    expect(body.result).toMatchObject({
      isError: true,
      structuredContent: { status: 400, code: expectedCode },
    });
    expect(f.repoFiles).not.toHaveBeenCalled();
  });

  it("keeps account failures inside the existing MCP tool error envelope", async () => {
    const f = fixture();
    f.repoFiles.mockResolvedValue({ ok: false, status: 409, error: "Revision conflict", errorCode: "revision_conflict", extra: { currentRevision: "new" } });
    const { body } = await f.call("mcpfs_skills_write", { path: "guide/SKILL.md", content: "hello", ifMatch: "old" });
    expect(body).toMatchObject({ jsonrpc: "2.0", id: 7, result: { isError: true, structuredContent: { error: "Revision conflict", status: 409, code: "revision_conflict", currentRevision: "new" } } });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
  });

  it("cannot bypass auth or the tenant boundary with a native tool name", async () => {
    const f = fixture();
    expect((await f.rpc("tools/call", { name: "mcpfs_skills_list" }, origin, false)).status).toBe(401);
    expect((await f.rpc("tools/call", { name: "mcpfs_skills_list" }, "https://bob.mcpfs.xyz")).status).toBe(403);
    expect(f.repoFiles).not.toHaveBeenCalled();
  });
});
