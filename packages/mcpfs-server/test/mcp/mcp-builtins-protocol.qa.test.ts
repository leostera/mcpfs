import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  RpcTarget: class {},
  WorkerEntrypoint: class {},
}));

import { handleWorkerRequest, type AccountStub } from "../../src/index";
import { assertNoSecretsInRepoContent, normalizeRepoRelativePath, parseSkillFrontmatter } from "../../src/account/repo-files";
import { generateDeviceToken } from "../../src/secrets";
import { HttpError, isRecord, type RepoFileAction } from "../../src/types";

// Every request enters the real Worker /mcp route. Only account storage is replaced;
// the disposable account cannot contact a provider, Artifacts, or a live account.
function fixture(scopes: {
  allowedServers?: readonly string[];
  allowedSkills?: readonly string[];
  allowedWorkspaces?: readonly string[];
} = {}) {
  const token = generateDeviceToken("alice");
  const gitToken = "disposable-git-token-not-for-model-context";
  const skills = new Map([["visible/SKILL.md", "---\nname: visible\n---\n\nSafe skill.\n"], ["hidden/SKILL.md", "---\nname: hidden\n---\n\nPrivate skill.\n"]]);
  const workspaces = new Map([["visible", new Map([["notes.md", "workspace text"]])], ["hidden", new Map([["private.md", "private workspace text"]])]]);
  const workspaceInfo = (name: string) => ({ name, repo: `u-alice-ws-${name}`, remote: `https://artifacts.invalid/${name}.git`, token: gitToken, expiresAt: "2030-01-01T00:00:00Z" });
  const repoFiles = vi.fn(async (userId: string, action: RepoFileAction, origin: string) => {
    expect(userId).toBe("alice");
    expect(origin).toBe("https://alice.mcpfs.xyz");
    if (action.scope !== "skills" && action.scope !== "workspace") throw new Error("Unexpected external repository access");
    const files = action.scope === "skills" ? skills : workspaces.get(action.workspace);
    if (!files) return { ok: false as const, status: 404, error: "Unknown fixture workspace", errorCode: "workspace_not_found" };
    const entries = [...files].map(([path, content]) => ({ path, size: new TextEncoder().encode(content).length, isBinary: false }));
    if (action.op === "list") {
      const skillEntries = [...files.keys()].filter(path => path.endsWith("/SKILL.md")).map(path => {
        const dir = path.slice(0, path.lastIndexOf("/"));
        const frontmatter = parseSkillFrontmatter(files.get(path) ?? "");
        return { id: dir, name: frontmatter.name ?? dir, description: "fixture", dir, entryPath: path, tags: [], files: entries.filter(file => file.path.startsWith(dir + "/")) };
      });
      return { ok: true as const, value: { repo: "u-alice-skills", commit: "a".repeat(40), files: entries, commits: [{ oid: "a".repeat(40), shortOid: "aaaaaaa", message: "fixture history for hidden/SKILL.md", author: "fixture", timestamp: 1 }], skills: skillEntries } };
    }
    if (action.op === "history") return { ok: true as const, value: { path: action.path, commit: "a".repeat(40), commits: [] } };
    if (action.op === "import") {
      // Dispatch-only fixture: no source repository is fetched or credential issued.
      if (action.scope === "skills") return { ok: true as const, value: { skill: action.input.name ?? "imported", sourceUrl: action.input.url, commit: "a".repeat(40), fileCount: 0, files: [] } };
      return { ok: true as const, value: { workspace: action.workspace, repo: `u-alice-ws-${action.workspace}`, remote: "https://artifacts.invalid/import.git", sourceUrl: action.input.url, commit: "a".repeat(40), fileCount: 0, created: true as const } };
    }
    if (action.op === "export") return { ok: true as const, value: { workspace: action.workspace, repo: `u-alice-ws-${action.workspace}`, remote: "https://artifacts.invalid/export.git", token: gitToken, expiresAt: "2030-01-01T00:00:00Z", access: action.input.access ?? "read", cloneUrl: "https://artifacts.invalid/export.git", cloneCommand: "fixture-only" } };
    if (action.op === "tree") return { ok: true as const, value: { workspace: action.workspace, repo: `u-alice-ws-${action.workspace}`, commit: "a".repeat(40), files: entries, commits: [] } };
    try {
      if (action.op === "read") {
        const path = normalizeRepoRelativePath(action.path);
        const content = files.get(path);
        if (content === undefined) return { ok: false as const, status: 404, error: "Missing fixture file", errorCode: "file_not_found" };
        return { ok: true as const, value: { path, content, size: new TextEncoder().encode(content).length, isBinary: false, commit: "a".repeat(40) } };
      }
      if (action.op === "write") {
        const path = normalizeRepoRelativePath(action.input.path);
        assertNoSecretsInRepoContent(path, action.input.content, []);
        files.set(path, action.input.content);
        return { ok: true as const, value: { path, size: new TextEncoder().encode(action.input.content).length, changed: true, commit: "b".repeat(40) } };
      }
      if (action.op === "delete") {
        const path = normalizeRepoRelativePath(action.path, { allowTrailingSlash: action.precondition === undefined });
        const explicitDirectory = action.path.trim().endsWith("/");
        if (action.precondition) {
          const existing = files.get(path);
          if (existing === undefined) {
            if ([...files.keys()].some(key => key.startsWith(path + "/"))) {
              return { ok: false as const, status: 409, error: `Deleting directory "${path}" is not supported`, errorCode: "operation_not_supported" };
            }
            return { ok: false as const, status: 404, error: "Missing fixture file", errorCode: "file_not_found" };
          }
          const currentRevision = `rev:${existing.length}`;
          if (action.precondition.expectedRevision !== currentRevision) {
            return { ok: false as const, status: 412, error: `ifMatch does not match current revision of ${path}`, errorCode: "revision_mismatch", extra: { currentRevision } };
          }
          files.delete(path);
          return { ok: true as const, value: { path, deletedFiles: [path], changed: true, commit: "c".repeat(40) } };
        }
        const deletedFiles = !explicitDirectory && files.has(path)
          ? [path]
          : [...files.keys()].filter(key => key.startsWith(path + "/"));
        if (!deletedFiles.length) return { ok: false as const, status: 404, error: "Missing fixture file", errorCode: "file_not_found" };
        for (const key of deletedFiles) files.delete(key);
        return { ok: true as const, value: { path, deletedFiles, changed: true, commit: "c".repeat(40) } };
      }
    } catch (error) {
      if (error instanceof HttpError) return { ok: false as const, status: error.status, error: error.message, errorCode: error.errorCode };
      throw error;
    }
    throw new Error("Unsupported fixture repository operation");
  });
  const listWorkspaces = vi.fn(async () => ({ ok: true as const, value: [...workspaces.keys()].map(workspaceInfo) }));
  const ensureWorkspace = vi.fn(async (userId: string, name: string) => {
    expect(userId).toBe("alice");
    const created = !workspaces.has(name);
    if (created) workspaces.set(name, new Map());
    return { ok: true as const, value: { ...workspaceInfo(name), created } };
  });
  const deleteWorkspace = vi.fn(async (name: string) => ({ ok: true as const, value: { deleted: workspaces.delete(name) } }));
  const verifyDeviceToken = vi.fn(async (candidate: string) => candidate === token ? { userId: "alice", deviceId: "qa-only", deviceName: "QA", ...scopes } : null);
  const implemented = { verifyDeviceToken, repoFiles, listWorkspaces, ensureWorkspace, deleteWorkspace };
  const stub = new Proxy(implemented, {
    get(target, key) {
      if (key in target) return target[key as keyof typeof target];
      return () => { throw new Error(`Unexpected account operation ${String(key)}`); };
    },
  }) as unknown as AccountStub;
  async function rpc(method: string, params: unknown = {}, options: { host?: string; auth?: boolean } = {}) {
    const response = await handleWorkerRequest(new Request(`https://${options.host ?? "alice.mcpfs.xyz"}/mcp`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(options.auth === false ? {} : { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify({ jsonrpc: "2.0", id: "qa", method, params }),
    }), {}, () => stub);
    const body: unknown = await response.json();
    expect(isRecord(body)).toBe(true);
    return { response, body: body as Record<string, unknown> };
  }
  async function call(name: string, args: unknown = {}) {
    const { response, body } = await rpc("tools/call", { name, arguments: args });
    expect(response.status).toBe(200);
    expect(body.id).toBe("qa");
    return body;
  }
  return { rpc, call, skills, workspaces, repoFiles, listWorkspaces, ensureWorkspace, deleteWorkspace, gitToken };
}

function result(body: Record<string, unknown>): Record<string, unknown> {
  expect(isRecord(body.result), JSON.stringify(body)).toBe(true);
  return body.result as Record<string, unknown>;
}
function payload(body: Record<string, unknown>): Record<string, unknown> {
  const out = result(body);
  expect(Array.isArray(out.content)).toBe(true);
  const first = (out.content as { type: string; text: string }[])[0];
  if (!first) throw new Error("Expected a text content block");
  expect(first.type).toBe("text");
  const decoded: unknown = JSON.parse(first.text);
  expect(isRecord(decoded)).toBe(true);
  expect(out.structuredContent).toEqual(decoded);
  return decoded as Record<string, unknown>;
}

// Pin operation names and schemas independently of the production definition array.
const operations: Record<string, string[]> = {
  mcpfs_skills_list: [],
  mcpfs_skills_read: ["path"],
  mcpfs_skills_history: ["path"],
  mcpfs_skills_import: ["url"],
  mcpfs_skills_write: ["path", "content"],
  mcpfs_skills_delete: ["path"],
  mcpfs_workspaces_list: [],
  mcpfs_workspaces_create: ["name"],
  mcpfs_workspaces_delete: ["name"],
  mcpfs_workspaces_tree: ["name"],
  mcpfs_workspaces_read: ["name", "path"],
  mcpfs_workspaces_history: ["name", "path"],
  mcpfs_workspaces_import: ["url"],
  mcpfs_workspaces_export: ["name"],
  mcpfs_workspaces_write: ["name", "path", "content"],
  mcpfs_workspaces_delete_file: ["name", "path"],
};

const optionalFields: Record<string, string[]> = {
  mcpfs_skills_read: ["at", "commit"],
  mcpfs_skills_history: ["commit"],
  mcpfs_skills_write: ["message", "ifMatch", "ifNoneMatch"],
  mcpfs_skills_delete: ["message", "ifMatch"],
  mcpfs_skills_import: ["name", "branch", "subpath", "token"],
  mcpfs_workspaces_tree: ["branch"],
  mcpfs_workspaces_read: ["branch", "at", "commit"],
  mcpfs_workspaces_history: ["branch", "commit"],
  mcpfs_workspaces_write: ["branch", "message", "ifMatch", "ifNoneMatch"],
  mcpfs_workspaces_delete_file: ["branch", "message", "ifMatch"],
  mcpfs_workspaces_import: ["name", "branch", "subpath", "token"],
  mcpfs_workspaces_export: ["access", "ttlSeconds"],
};

describe("independent /mcp built-in protocol QA", () => {
  it("advertises complete callable families without removing legacy tools", async () => {
    const f = fixture();
    const tools = result((await f.rpc("tools/list")).body).tools as { name: string; inputSchema: Record<string, unknown> }[];
    const names = tools.map(tool => tool.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter(name => name.startsWith("mcpfs_skills_") || name.startsWith("mcpfs_workspaces_")).sort()).toEqual(Object.keys(operations).sort());
    for (const name of ["list_mcp_servers", "add_mcp_server", "remove_mcp_server", "sync_mcp_servers", "list_workspaces", "create_workspace", "audit_log", "call_tool", "run_code", "search_tools", "describe_tool"]) expect(names).toContain(name);
    for (const [name, required] of Object.entries(operations)) {
      const tool = tools.find(tool => tool.name === name);
      expect(tool, name).toBeDefined();
      expect(tool!.inputSchema.type).toBe("object");
      expect(tool!.inputSchema.additionalProperties).toBe(false);
      expect([...(tool!.inputSchema.required as string[] | undefined ?? [])].sort()).toEqual([...required].sort());
      const properties = tool!.inputSchema.properties as Record<string, Record<string, unknown>>;
      expect(Object.keys(properties).sort(), name).toEqual([...required, ...(optionalFields[name] ?? [])].sort());
      if (required.includes("name")) expect(properties.name?.maxLength, name).toBe(32);
      if (required.includes("path")) expect(properties.path?.maxLength, name).toBe(512);
      if (required.includes("content")) expect(properties.content?.maxLength, name).toBe(524_288);
    }
    expect(f.repoFiles).not.toHaveBeenCalled();
    expect(f.listWorkspaces).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated and wrong-account calls before storage access", async () => {
    const f = fixture();
    for (const name of Object.keys(operations)) {
      expect((await f.rpc("tools/call", { name, arguments: {} }, { auth: false })).response.status).toBe(401);
      expect((await f.rpc("tools/call", { name, arguments: {} }, { host: "bob.mcpfs.xyz" })).response.status).toBe(403);
    }
    expect(f.repoFiles).not.toHaveBeenCalled();
    expect(f.listWorkspaces).not.toHaveBeenCalled();
    expect(f.ensureWorkspace).not.toHaveBeenCalled();
    expect(f.deleteWorkspace).not.toHaveBeenCalled();
  });

  it("uses protocol errors for malformed arguments and tool errors for unknown tools", async () => {
    const f = fixture();
    for (const args of [null, [], "bad", 17]) {
      const body = await f.call("mcpfs_skills_list", args);
      expect(body.error).toMatchObject({ code: -32602 });
    }
    expect(result(await f.call("mcpfs_skills_typo")).isError).toBe(true);
    expect(result(await f.call("mcpfs_workspaces_typo")).isError).toBe(true);
    expect(f.repoFiles).not.toHaveBeenCalled();
  });

  it("roundtrips skill file mutations with no workspace or provider side effects", async () => {
    const f = fixture();
    const path = "disposable/SKILL.md";
    const content = "# Disposable\n\nUnicode λ and trailing newline.\n";
    expect(result(await f.call("mcpfs_skills_write", { path, content })).isError).not.toBe(true);
    expect(f.skills.get(path)).toBe(content);
    expect(payload(await f.call("mcpfs_skills_read", { path })).content).toBe(content);
    expect(result(await f.call("mcpfs_skills_delete", { path })).isError).not.toBe(true);
    expect(f.skills.has(path)).toBe(false);
    const missing = await f.call("mcpfs_skills_read", { path });
    expect(result(missing).isError).toBe(true);
    expect(payload(missing)).toMatchObject({ status: 404, code: "file_not_found" });
    expect(f.ensureWorkspace).not.toHaveBeenCalled();
    expect(f.deleteWorkspace).not.toHaveBeenCalled();
  });

  it("creates idempotently and isolates workspace file mutations from skills", async () => {
    const f = fixture();
    const name = "disposable";
    const path = "notes.md";
    expect(payload(await f.call("mcpfs_workspaces_create", { name })).created).toBe(true);
    expect(payload(await f.call("mcpfs_workspaces_create", { name })).created).toBe(false);
    expect(result(await f.call("mcpfs_workspaces_write", { name, path, content: "new workspace text" })).isError).not.toBe(true);
    expect(payload(await f.call("mcpfs_workspaces_read", { name, path })).content).toBe("new workspace text");
    expect(payload(await f.call("mcpfs_workspaces_tree", { name })).files).toEqual([expect.objectContaining({ path })]);
    expect(result(await f.call("mcpfs_workspaces_delete_file", { name, path })).isError).not.toBe(true);
    expect(f.workspaces.get(name)?.has(path)).toBe(false);
    expect(result(await f.call("mcpfs_workspaces_delete", { name })).isError).not.toBe(true);
    expect(f.workspaces.has(name)).toBe(false);
    expect(f.skills.size).toBe(2);
  });

  it("confines allowlisted reads and lists without exposing hidden metadata", async () => {
    const f = fixture({ allowedSkills: ["visible"], allowedWorkspaces: ["visible"] });
    for (const name of ["mcpfs_skills_list", "mcpfs_workspaces_list", "list_workspaces"]) {
      const body = await f.call(name);
      expect(result(body).isError).not.toBe(true);
      expect(JSON.stringify(body)).toContain("visible");
      expect(JSON.stringify(body)).not.toContain("hidden");
      expect(JSON.stringify(body)).not.toContain(f.gitToken);
    }
    expect(payload(await f.call("mcpfs_skills_read", { path: "visible/SKILL.md" })).content).toContain("Safe skill");
    expect(payload(await f.call("mcpfs_workspaces_read", { name: "visible", path: "notes.md" })).content).toBe("workspace text");
    f.repoFiles.mockClear();
    for (const [name, args] of [["mcpfs_skills_read", { path: "hidden/SKILL.md" }], ["mcpfs_workspaces_read", { name: "hidden", path: "private.md" }], ["mcpfs_workspaces_tree", { name: "hidden" }]] as const) {
      const body = await f.call(name, args);
      expect(result(body).isError).toBe(true);
      expect(payload(body).status).toBe(403);
    }
    expect(f.repoFiles).not.toHaveBeenCalled();
  });

  it("does not let mutable frontmatter names expose a disallowed skill directory", async () => {
    const f = fixture({ allowedSkills: ["visible"] });
    f.skills.set("hidden/SKILL.md", "---\nname: visible\n---\n\nPrivate skill with an aliased display name.\n");
    const body = await f.call("mcpfs_skills_list");
    expect(result(body).isError).not.toBe(true);
    expect(JSON.stringify(body)).not.toContain("hidden/");
    expect(JSON.stringify(body)).toContain("visible/SKILL.md");
  });

  it("forwards history, revision and branch options without conflating historical reads and cache hints", async () => {
    const f = fixture();
    const at = "A".repeat(40);
    const commit = "b".repeat(40);
    for (const [name, args, action] of [
      ["mcpfs_skills_history", { path: "visible/SKILL.md", commit }, { scope: "skills", op: "history", path: "visible/SKILL.md", commitHint: commit }],
      ["mcpfs_workspaces_history", { name: "visible", path: "notes.md", branch: "qa/review", commit }, { scope: "workspace", workspace: "visible", op: "history", path: "notes.md", branch: "qa/review", commitHint: commit }],
      ["mcpfs_skills_read", { path: "visible/SKILL.md", at, commit }, { scope: "skills", op: "read", path: "visible/SKILL.md", at: at.toLowerCase() }],
      ["mcpfs_workspaces_read", { name: "visible", path: "notes.md", branch: "qa/review", at, commit }, { scope: "workspace", workspace: "visible", op: "read", path: "notes.md", branch: "qa/review", at: at.toLowerCase() }],
    ] as const) {
      expect(result(await f.call(name, args)).isError, name).not.toBe(true);
      expect(f.repoFiles).toHaveBeenLastCalledWith("alice", action, "https://alice.mcpfs.xyz");
    }
    expect(result(await f.call("mcpfs_workspaces_write", { name: "visible", path: "notes.md", content: "revision checked", ifMatch: "old-revision", branch: "qa/review" })).isError).not.toBe(true);
    expect(f.repoFiles).toHaveBeenLastCalledWith("alice", { scope: "workspace", workspace: "visible", op: "write", branch: "qa/review", input: { path: "notes.md", content: "revision checked", precondition: { mode: "if_match", expectedRevision: "old-revision" } } }, "https://alice.mcpfs.xyz");
  });

  it("routes explicit import/export only to disposable account stubs", async () => {
    const f = fixture();
    for (const name of ["mcpfs_skills_import", "mcpfs_workspaces_import"]) {
      expect(result(await f.call(name, { url: "https://source.invalid/repo.git", name: "visible", branch: "main", subpath: "docs" })).isError).not.toBe(true);
      expect(f.repoFiles).toHaveBeenLastCalledWith("alice", expect.objectContaining({ op: "import", input: { url: "https://source.invalid/repo.git", name: "visible", branch: "main", subpath: "docs" } }), "https://alice.mcpfs.xyz");
    }
    const exported = await f.call("mcpfs_workspaces_export", { name: "visible", access: "read", ttlSeconds: 300 });
    expect(result(exported).isError).not.toBe(true);
    // Explicit export is intentionally sensitive; ordinary list/create never return this field.
    expect(payload(exported).token).toBe(f.gitToken);
    expect(f.repoFiles).toHaveBeenLastCalledWith("alice", { scope: "workspace", workspace: "visible", op: "export", input: { access: "read", ttlSeconds: 300 } }, "https://alice.mcpfs.xyz");
  });

  it("treats even empty unrelated allowlists as scoped for every mutation", async () => {
    for (const scopes of [{ allowedServers: [] }, { allowedSkills: [] }, { allowedWorkspaces: [] }]) {
      const f = fixture(scopes);
      for (const [name, args] of [
        ["mcpfs_skills_write", { path: "visible/SKILL.md", content: "replacement" }],
        ["mcpfs_skills_delete", { path: "visible/SKILL.md" }],
        ["mcpfs_workspaces_create", { name: "disposable" }],
        ["mcpfs_workspaces_delete", { name: "visible" }],
        ["mcpfs_workspaces_write", { name: "visible", path: "notes.md", content: "replacement" }],
        ["mcpfs_workspaces_delete_file", { name: "visible", path: "notes.md" }],
        ["mcpfs_skills_import", { url: "https://source.invalid/repo.git" }],
        ["mcpfs_workspaces_import", { url: "https://source.invalid/repo.git" }],
        ["mcpfs_workspaces_export", { name: "visible" }],
      ] as const) {
        const body = await f.call(name, args);
        expect(result(body).isError, name).toBe(true);
        expect(payload(body).status, name).toBe(403);
      }
      expect(f.repoFiles).not.toHaveBeenCalled();
      expect(f.ensureWorkspace).not.toHaveBeenCalled();
      expect(f.deleteWorkspace).not.toHaveBeenCalled();
    }
  });

  it("rejects invalid schema inputs and traversal without modifying files", async () => {
    const f = fixture();
    for (const [name, args] of [
      ["mcpfs_skills_read", {}],
      ["mcpfs_skills_write", { path: "visible/SKILL.md", content: 7 }],
      ["mcpfs_skills_list", { unexpected: true }],
      ["mcpfs_workspaces_create", { name: "../escape" }],
      ["mcpfs_workspaces_read", { name: "visible", path: "notes.md", branch: 42 }],
    ] as const) {
      const body = await f.call(name, args);
      expect(result(body).isError, name).toBe(true);
      expect(payload(body).status, name).toBe(400);
    }
    expect(f.repoFiles).not.toHaveBeenCalled();
    for (const path of ["../escape", "/absolute", ".git/config", "nested/.GIT/config", "bad\\name", "a//b", "a/../b"]) {
      const body = await f.call("mcpfs_skills_write", { path, content: "no mutation" });
      expect(result(body).isError, path).toBe(true);
    }
    expect([...f.skills.keys()]).toEqual(["visible/SKILL.md", "hidden/SKILL.md"]);
    expect(f.ensureWorkspace).not.toHaveBeenCalled();
  });

  it("preserves existing trailing-slash directory deletion semantics", async () => {
    const f = fixture();
    f.skills.set("disposable/SKILL.md", "fixture");
    f.skills.set("disposable/nested/notes.md", "fixture");
    expect(result(await f.call("mcpfs_skills_delete", { path: "disposable/" })).isError).not.toBe(true);
    expect([...f.skills.keys()].some(path => path.startsWith("disposable/"))).toBe(false);
    f.workspaces.get("visible")!.set("disposable/nested/notes.md", "fixture");
    expect(result(await f.call("mcpfs_workspaces_delete_file", { name: "visible", path: "disposable/" })).isError).not.toBe(true);
    expect([...f.workspaces.get("visible")!.keys()]).toEqual(["notes.md"]);
    expect(f.repoFiles).toHaveBeenLastCalledWith("alice", expect.objectContaining({ path: "disposable/" }), "https://alice.mcpfs.xyz");
    for (const [name, args] of [["mcpfs_skills_delete", { path: "visible/SKILL.md/" }], ["mcpfs_workspaces_delete_file", { name: "visible", path: "notes.md/" }]] as const) {
      const body = await f.call(name, args);
      expect(result(body).isError).toBe(true);
      expect(payload(body).status).toBe(404);
    }
    expect(f.skills.has("visible/SKILL.md")).toBe(true);
    expect(f.workspaces.get("visible")!.has("notes.md")).toBe(true);
  });

  it("enforces optional ifMatch preconditions on single-file delete and rejects trailing-slash directories with ifMatch", async () => {
    const f = fixture();
    const skillText = f.skills.get("visible/SKILL.md");
    const visibleWs = f.workspaces.get("visible");
    const wsText = visibleWs?.get("notes.md");
    if (skillText === undefined || !visibleWs || wsText === undefined) {
      throw new Error("Expected seeded visible skill and workspace files");
    }

    // Trailing-slash directory path with ifMatch is rejected before storage access
    const dirWithIfMatch = await f.call("mcpfs_skills_delete", { path: "visible/", ifMatch: `rev:${skillText.length}` });
    expect(result(dirWithIfMatch).isError).toBe(true);
    expect(payload(dirWithIfMatch)).toMatchObject({ status: 400, code: "invalid_path" });
    expect(f.repoFiles).not.toHaveBeenCalled();

    // Revision mismatch returns 412 with currentRevision and leaves file intact
    const staleSkill = await f.call("mcpfs_skills_delete", { path: "visible/SKILL.md", ifMatch: "rev:stale" });
    expect(result(staleSkill).isError).toBe(true);
    expect(payload(staleSkill)).toMatchObject({ status: 412, code: "revision_mismatch", currentRevision: `rev:${skillText.length}` });
    expect(f.skills.has("visible/SKILL.md")).toBe(true);

    const staleWs = await f.call("mcpfs_workspaces_delete_file", { name: "visible", path: "notes.md", ifMatch: "rev:stale" });
    expect(result(staleWs).isError).toBe(true);
    expect(payload(staleWs)).toMatchObject({ status: 412, code: "revision_mismatch", currentRevision: `rev:${wsText.length}` });
    expect(visibleWs.has("notes.md")).toBe(true);

    // Matching revision deletes the file cleanly
    expect(result(await f.call("mcpfs_skills_delete", { path: "visible/SKILL.md", ifMatch: `rev:${skillText.length}` })).isError).not.toBe(true);
    expect(f.skills.has("visible/SKILL.md")).toBe(false);

    expect(result(await f.call("mcpfs_workspaces_delete_file", { name: "visible", path: "notes.md", ifMatch: `rev:${wsText.length}` })).isError).not.toBe(true);
    expect(visibleWs.has("notes.md")).toBe(false);
  });

  it("redacts Git tokens in both family and legacy workspace operations", async () => {
    const f = fixture();
    for (const [name, args] of [["mcpfs_workspaces_list", {}], ["list_workspaces", {}], ["mcpfs_workspaces_create", { name: "disposable" }], ["create_workspace", { name: "legacy" }]] as const) {
      const body = await f.call(name, args);
      expect(result(body).isError).not.toBe(true);
      expect(JSON.stringify(body)).not.toContain(f.gitToken);
      expect(JSON.stringify(body)).not.toContain("expiresAt");
    }
  });
});
