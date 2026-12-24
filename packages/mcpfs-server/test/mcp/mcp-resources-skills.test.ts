import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  MCP_INVALID_PARAMS_CODE,
  MCP_RESOURCE_NOT_FOUND_CODE,
  MCP_RESOURCES_PAGE_SIZE,
} from "../../src/account/mcp/resources";
import { parseYamlFrontmatter } from "../../src/account/mcp/yaml-frontmatter";
import { normalizeRepoRelativePath, parseSkillFrontmatter } from "../../src/account/repo-files";
import { handleWorkerRequest, type AccountStub } from "../../src/index";
import { generateDeviceToken } from "../../src/secrets";
import { HttpError, isRecord, type RepoFileEntry, type WorkspaceRepoInfo } from "../../src/types";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected ${label} to be an object`);
  }
  return value;
}

function expectRecordArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new Error(`Expected ${label} to be an array`);
  }
  return value.map((item, idx) => expectRecord(item, `${label}[${idx}]`));
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`Expected ${label} to be a string`);
  }
  return value;
}

function expectNumber(value: unknown, label: string): number {
  if (typeof value !== "number") {
    throw new Error(`Expected ${label} to be a number`);
  }
  return value;
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(out);
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function isBinaryBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) return true;
  }
  try {
    decoder.decode(bytes);
    return false;
  } catch {
    return true;
  }
}

function mcpReq(url: string, body: unknown, token?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function callMcpJson(
  stub: AccountStub,
  body: unknown,
  token: string,
  url = "https://alice.mcpfs.xyz/mcp",
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await handleWorkerRequest(mcpReq(url, body, token), {}, () => stub);
  const parsed: unknown = await res.json();
  return { status: res.status, json: expectRecord(parsed, "MCP JSON response") };
}

interface InMemoryRepoFixture {
  readonly skillFiles: Map<string, Uint8Array>;
  readonly workspaces: Map<string, { readonly files: Map<string, Uint8Array>; readonly commitMs: number }>;
  readonly skillsCommitMs?: number;
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
}

function makeRepoBackedStub(token: string, fixture: InMemoryRepoFixture): AccountStub {
  const unimplemented = async (): Promise<never> => {
    throw new Error("Unexpected stub method call");
  };

  async function buildEntries(files: Map<string, Uint8Array>): Promise<RepoFileEntry[]> {
    const sorted = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Promise.all(
      sorted.map(async ([path, bytes]): Promise<RepoFileEntry> => ({
        path,
        size: bytes.byteLength,
        isBinary: isBinaryBytes(bytes),
        sha256: await sha256HexBytes(bytes),
      })),
    );
  }

  return {
    login: unimplemented,
    verifyDeviceToken: async (tok) =>
      tok === token
        ? {
            userId: "alice",
            deviceId: "dev-1",
            deviceName: "agent",
            ...(fixture.allowedServers ? { allowedServers: fixture.allowedServers } : {}),
            ...(fixture.allowedSkills ? { allowedSkills: fixture.allowedSkills } : {}),
          }
        : null,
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
    listWorkspaces: async () => ({
      ok: true,
      value: [...fixture.workspaces.entries()].map(
        ([name, ws]): WorkspaceRepoInfo => ({
          name,
          repo: `u-alice-ws-${name}`,
          remote: `https://artifacts.example/u-alice-ws-${name}.git`,
          token: `secret-git-write-token-${name}-MUST-NOT-LEAK`,
          expiresAt: "2030-01-01T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
          lastCommit: {
            oid: "1111111111111111111111111111111111111111",
            message: `Update ${name}`,
            timestamp: ws.commitMs,
          },
          fileCount: ws.files.size,
        }),
      ),
    }),
    ensureWorkspace: unimplemented,
    deleteWorkspace: unimplemented,
    repoFiles: async (_userId, action) => {
      try {
        if (action.scope === "skills") {
          if (action.op === "list") {
            const files = await buildEntries(fixture.skillFiles);
            const skillEntries = files.filter((f) => f.path === "SKILL.md" || f.path.endsWith("/SKILL.md"));
            const skills = skillEntries.map((entry) => {
              const slashIdx = entry.path.lastIndexOf("/");
              const dir = slashIdx === -1 ? "" : entry.path.slice(0, slashIdx);
              const bytes = fixture.skillFiles.get(entry.path) ?? new Uint8Array();
              const md = isBinaryBytes(bytes) ? "" : decoder.decode(bytes);
              const parsed = parseSkillFrontmatter(md);
              const rawFm = md ? parseYamlFrontmatter(md) : null;
              const prefix = dir ? `${dir}/` : "";
              const relatedFiles = dir
                ? files.filter((f) => f.path.startsWith(prefix))
                : files.filter((f) => !f.path.includes("/"));
              return {
                id: dir || "root",
                name: parsed.name ?? (dir.split("/").pop() || "root"),
                description: parsed.description ?? "",
                entryPath: entry.path,
                dir,
                tags: parsed.tags,
                files: relatedFiles,
                ...(rawFm ? { frontmatter: rawFm } : {}),
              };
            });
            return {
              ok: true,
              value: {
                repo: "u-alice-skills",
                commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                skills,
                files,
                commits:
                  fixture.skillsCommitMs !== undefined
                    ? [
                        {
                          oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                          shortOid: "aaaaaaa",
                          message: "Update skills",
                          author: "mcpfs",
                          timestamp: fixture.skillsCommitMs,
                        },
                      ]
                    : [],
              },
            };
          }
          if (action.op === "read") {
            const rel = normalizeRepoRelativePath(action.path);
            const bytes = fixture.skillFiles.get(rel);
            if (!bytes) {
              return { ok: false, status: 404, error: `File "${rel}" not found`, errorCode: "file_not_found" };
            }
            const binary = isBinaryBytes(bytes);
            return {
              ok: true,
              value: {
                path: rel,
                size: bytes.byteLength,
                isBinary: binary,
                content: binary ? null : decoder.decode(bytes),
                ...(binary ? { blobBase64: encodeBase64(bytes) } : {}),
                commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              },
            };
          }
        } else if (action.scope === "workspace") {
          const ws = fixture.workspaces.get(action.workspace);
          if (!ws) {
            return {
              ok: false,
              status: 404,
              error: `Unknown workspace "${action.workspace}"`,
              errorCode: "workspace_not_found",
            };
          }
          if (action.op === "tree") {
            return {
              ok: true,
              value: {
                workspace: action.workspace,
                repo: `u-alice-ws-${action.workspace}`,
                commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                files: await buildEntries(ws.files),
                commits: [
                  {
                    oid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                    shortOid: "bbbbbbb",
                    message: `Update ${action.workspace}`,
                    author: "mcpfs",
                    timestamp: ws.commitMs,
                  },
                ],
              },
            };
          }
          if (action.op === "read") {
            const rel = normalizeRepoRelativePath(action.path);
            const bytes = ws.files.get(rel);
            if (!bytes) {
              return { ok: false, status: 404, error: `File "${rel}" not found`, errorCode: "file_not_found" };
            }
            const binary = isBinaryBytes(bytes);
            return {
              ok: true,
              value: {
                path: rel,
                size: bytes.byteLength,
                isBinary: binary,
                content: binary ? null : decoder.decode(bytes),
                ...(binary ? { blobBase64: encodeBase64(bytes) } : {}),
                commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              },
            };
          }
        }
        return { ok: false, status: 500, error: "Unsupported mock op" };
      } catch (err) {
        if (err instanceof HttpError) {
          return { ok: false, status: err.status, error: err.message, errorCode: err.errorCode };
        }
        throw err;
      }
    },
    agents: unimplemented,
    providers: unimplemented,
    invokeTool: unimplemented,
    listAuditCalls: unimplemented,
    getAuditCall: unimplemented,
    queryToolCatalog: unimplemented,
  };
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

function makeDefaultFixture(overrides?: Partial<InMemoryRepoFixture>): InMemoryRepoFixture {
  const codeReviewSkill = [
    "---",
    "name: code-review",
    "description: Review pull requests using the team checklist.",
    "license: Apache-2.0",
    "allowed-tools: Read Grep",
    "tags: [git, review]",
    "metadata:",
    "  author: leostera",
    "  revision: 2",
    "---",
    "",
    "# Code Review",
    "",
    "Read `references/checklist.md` before commenting.",
    "",
  ].join("\n");

  const refundsSkill = [
    "---",
    "name: refunds",
    "description: >-",
    "  Process customer refund requests",
    "  per company policy.",
    "---",
    "",
    "# Refunds",
    "",
  ].join("\n");

  const invalidMismatchedSkill = [
    "---",
    "name: wrong-name",
    "description: Should not appear in skills/list because folder name mismatches.",
    "---",
    "",
    "# Mismatched",
    "",
  ].join("\n");

  return {
    skillsCommitMs: Date.parse("2026-04-01T12:00:00.000Z"),
    skillFiles: new Map<string, Uint8Array>([
      ["code-review/SKILL.md", encoder.encode(codeReviewSkill)],
      ["code-review/references/checklist.md", encoder.encode("# Checklist\n\nCheck invariants.\n")],
      ["code-review/assets/badge.png", PNG_BYTES],
      ["acme/billing/refunds/SKILL.md", encoder.encode(refundsSkill)],
      ["mismatched-dir/SKILL.md", encoder.encode(invalidMismatchedSkill)],
      ["README.md", encoder.encode("# Skills Repo\n")],
      [".gitkeep", new Uint8Array()],
    ]),
    workspaces: new Map([
      [
        "notes",
        {
          commitMs: Date.parse("2026-04-02T08:30:00.000Z"),
          files: new Map<string, Uint8Array>([
            ["README.md", encoder.encode("# Notes\n")],
            ["drafts/spec.md", encoder.encode("# Spec Draft\n")],
            ["images/diagram.png", PNG_BYTES],
            [".gitkeep", new Uint8Array()],
          ]),
        },
      ],
      [
        "empty-ws",
        {
          commitMs: Date.parse("2026-04-03T00:00:00.000Z"),
          files: new Map<string, Uint8Array>([[".gitkeep", new Uint8Array()]]),
        },
      ],
    ]),
    ...overrides,
  };
}

describe("MCP Resources (resources/*) & Final SEP-2640 Skills Extension (io.modelcontextprotocol/skills)", () => {
  it("advertises resources and io.modelcontextprotocol/skills (directoryRead: true) in initialize and server/discover", async () => {
    const token = generateDeviceToken("alice");
    const stub = makeRepoBackedStub(token, makeDefaultFixture());

    const init = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2026-07-28" } },
      token,
    );
    expect(init.status).toBe(200);
    expect(init.json.result).toMatchObject({
      protocolVersion: "2026-07-28",
      capabilities: {
        tools: { listChanged: false },
        resources: {},
        extensions: {
          "io.modelcontextprotocol/skills": {
            directoryRead: true,
          },
        },
      },
      serverInfo: { name: "mcpfs", version: "0.17.0" },
    });

    const discover = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 2, method: "server/discover", params: {} },
      token,
    );
    expect(discover.status).toBe(200);
    const discResult = expectRecord(discover.json.result, "server/discover result");
    expect(discResult).toMatchObject({
      resultType: "complete",
      capabilities: {
        tools: { listChanged: false },
        resources: {},
        extensions: {
          "io.modelcontextprotocol/skills": {
            directoryRead: true,
          },
        },
      },
      cacheScope: "private",
    });
    expect(Array.isArray(discResult.supportedVersions)).toBe(true);
    expect(discResult.supportedVersions).toContain("2026-07-28");
    expect(discResult.supportedVersions).toContain("2025-11-25");
    expect(typeof discResult.ttlMs).toBe("number");
  });

  it("implements SEP-2640 skills/list and skills/get with verbatim frontmatter and verifiable SHA-256 manifests", async () => {
    const token = generateDeviceToken("alice");
    const stub = makeRepoBackedStub(token, makeDefaultFixture());

    const listRes = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 10, method: "skills/list", params: {} },
      token,
    );
    expect(listRes.status).toBe(200);
    const listResult = expectRecord(listRes.json.result, "skills/list result");
    expect(listResult.resultType).toBe("complete");
    expect(listResult.cacheScope).toBe("private");
    expect(expectNumber(listResult.ttlMs, "ttlMs")).toBeGreaterThanOrEqual(0);

    const skills = expectRecordArray(listResult.skills, "skills");
    expect(skills.map((s) => expectString(s.uri, "skill.uri"))).toEqual([
      "file:///skills/acme/billing/refunds/SKILL.md",
      "file:///skills/code-review/SKILL.md",
    ]);

    const codeReview = skills.find((s) => s.uri === "file:///skills/code-review/SKILL.md");
    expect(codeReview).toBeDefined();
    if (!codeReview) return;

    expect(codeReview.frontmatter).toEqual({
      name: "code-review",
      description: "Review pull requests using the team checklist.",
      license: "Apache-2.0",
      "allowed-tools": "Read Grep",
      tags: ["git", "review"],
      metadata: { author: "leostera", revision: 2 },
    });

    const manifest = expectRecordArray(codeReview.resources, "codeReview.resources");
    expect(manifest.map((r) => expectString(r.uri, "manifest.uri"))).toEqual([
      "file:///skills/code-review/SKILL.md",
      "file:///skills/code-review/assets/badge.png",
      "file:///skills/code-review/references/checklist.md",
    ]);

    // Verify EVERY file in the manifest via resources/read: exact byte length + exact SHA-256 digest!
    for (const item of manifest) {
      const itemUri = expectString(item.uri, "item.uri");
      const itemSize = expectNumber(item.size, "item.size");
      const itemDigest = expectString(item.digest, "item.digest");

      const readRes = await callMcpJson(
        stub,
        { jsonrpc: "2.0", id: 11, method: "resources/read", params: { uri: itemUri } },
        token,
      );
      expect(readRes.status).toBe(200);
      const readResult = expectRecord(readRes.json.result, "resources/read result");
      expect(readResult.resultType).toBe("complete");
      const contents = expectRecordArray(readResult.contents, "contents");
      expect(contents).toHaveLength(1);
      const content = contents[0];
      expect(content).toBeDefined();
      if (!content) continue;
      const rawBytes =
        typeof content.text === "string"
          ? encoder.encode(content.text)
          : decodeBase64(expectString(content.blob, "content.blob"));
      expect(rawBytes.byteLength).toBe(itemSize);
      expect(`sha256:${await sha256HexBytes(rawBytes)}`).toBe(itemDigest);
    }

    const refunds = skills.find((s) => s.uri === "file:///skills/acme/billing/refunds/SKILL.md");
    expect(refunds?.frontmatter).toEqual({
      name: "refunds",
      description: "Process customer refund requests per company policy.",
    });

    // skills/get returns identical entry for a served skill URI
    const getRes = await callMcpJson(
      stub,
      {
        jsonrpc: "2.0",
        id: 12,
        method: "skills/get",
        params: { uri: "file:///skills/code-review/SKILL.md" },
      },
      token,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.json.result).toMatchObject({
      resultType: "complete",
      skill: codeReview,
      cacheScope: "private",
    });

    // skills/get rejects unknown skill, mismatched skill, non-SKILL.md file, and traversal with -32602
    for (const badUri of [
      "file:///skills/does-not-exist/SKILL.md",
      "file:///skills/mismatched-dir/SKILL.md",
      "file:///skills/code-review/references/checklist.md",
      "file:///workspaces/notes/README.md",
      "file:///skills/../etc/passwd",
      "skill://code-review/SKILL.md",
    ]) {
      const errRes = await callMcpJson(
        stub,
        { jsonrpc: "2.0", id: 13, method: "skills/get", params: { uri: badUri } },
        token,
      );
      expect(errRes.status).toBe(200);
      expect(errRes.json.error).toMatchObject({ code: MCP_INVALID_PARAMS_CODE });
    }
  });

  it("implements resources/list across skills and workspaces with annotations, metadata, and templates", async () => {
    const token = generateDeviceToken("alice");
    const stub = makeRepoBackedStub(token, makeDefaultFixture());

    const listRes = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 20, method: "resources/list", params: {} },
      token,
    );
    expect(listRes.status).toBe(200);
    expect(JSON.stringify(listRes.json)).not.toContain("MUST-NOT-LEAK");

    const result = expectRecord(listRes.json.result, "resources/list result");
    expect(result.resultType).toBe("complete");
    expect(result.cacheScope).toBe("private");
    expect(result.nextCursor).toBeUndefined();

    const resources = expectRecordArray(result.resources, "resources");
    expect(resources.map((r) => expectString(r.uri, "resource.uri"))).toEqual([
      "file:///skills/README.md",
      "file:///skills/acme/billing/refunds/SKILL.md",
      "file:///skills/code-review/SKILL.md",
      "file:///skills/code-review/assets/badge.png",
      "file:///skills/code-review/references/checklist.md",
      "file:///skills/mismatched-dir/SKILL.md",
      "file:///workspaces/notes/README.md",
      "file:///workspaces/notes/drafts/spec.md",
      "file:///workspaces/notes/images/diagram.png",
    ]);

    const skillRes = resources.find((r) => r.uri === "file:///skills/code-review/SKILL.md");
    expect(skillRes).toMatchObject({
      uri: "file:///skills/code-review/SKILL.md",
      name: "code-review",
      description: "Review pull requests using the team checklist.",
      mimeType: "text/markdown",
      annotations: { lastModified: "2026-04-01T12:00:00.000Z" },
    });
    expect(expectNumber(skillRes?.size, "skillRes.size")).toBeGreaterThan(0);

    const pngRes = resources.find((r) => r.uri === "file:///workspaces/notes/images/diagram.png");
    expect(pngRes).toMatchObject({
      name: "diagram.png",
      mimeType: "image/png",
      size: PNG_BYTES.byteLength,
      annotations: { lastModified: "2026-04-02T08:30:00.000Z" },
    });

    const tplRes = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 21, method: "resources/templates/list", params: {} },
      token,
    );
    expect(tplRes.status).toBe(200);
    expect(tplRes.json.result).toMatchObject({
      resultType: "complete",
      cacheScope: "private",
      resourceTemplates: [
        { uriTemplate: "file:///skills/{+path}" },
        { uriTemplate: "file:///workspaces/{workspace}/{+path}" },
      ],
    });
  });

  it("paginates resources/list, skills/list, and resources/directory/read cleanly and rejects invalid cursors", async () => {
    const token = generateDeviceToken("alice");
    const totalSkills = MCP_RESOURCES_PAGE_SIZE + 7;
    const skillFiles = new Map<string, Uint8Array>();
    for (let i = 0; i < totalSkills; i++) {
      const slug = `skill-${String(i).padStart(3, "0")}`;
      skillFiles.set(
        `${slug}/SKILL.md`,
        encoder.encode(`---\nname: ${slug}\ndescription: Skill number ${i}\n---\n\n# ${slug}\n`),
      );
    }
    const stub = makeRepoBackedStub(token, {
      skillsCommitMs: Date.parse("2026-04-05T00:00:00.000Z"),
      skillFiles,
      workspaces: new Map(),
    });

    const seenSkills: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = await callMcpJson(
        stub,
        { jsonrpc: "2.0", id: 30 + pages, method: "skills/list", params: cursor ? { cursor } : {} },
        token,
      );
      const r = expectRecord(res.json.result, "skills/list page");
      const items = expectRecordArray(r.skills, "skills");
      seenSkills.push(...items.map((s) => expectString(s.uri, "skill.uri")));
      cursor = typeof r.nextCursor === "string" ? r.nextCursor : undefined;
      pages++;
    } while (cursor);
    expect(pages).toBe(2);
    expect(seenSkills).toHaveLength(totalSkills);

    const seenResources: string[] = [];
    cursor = undefined;
    pages = 0;
    do {
      const res = await callMcpJson(
        stub,
        {
          jsonrpc: "2.0",
          id: 40 + pages,
          method: "resources/list",
          params: cursor ? { cursor } : {},
        },
        token,
      );
      const r = expectRecord(res.json.result, "resources/list page");
      const items = expectRecordArray(r.resources, "resources");
      seenResources.push(...items.map((x) => expectString(x.uri, "resource.uri")));
      cursor = typeof r.nextCursor === "string" ? r.nextCursor : undefined;
      pages++;
    } while (cursor);
    expect(pages).toBe(2);
    expect(seenResources).toHaveLength(totalSkills);

    const seenDirs: string[] = [];
    cursor = undefined;
    pages = 0;
    do {
      const res = await callMcpJson(
        stub,
        {
          jsonrpc: "2.0",
          id: 50 + pages,
          method: "resources/directory/read",
          params: { uri: "file:///skills", ...(cursor ? { cursor } : {}) },
        },
        token,
      );
      const r = expectRecord(res.json.result, "directory page");
      const items = expectRecordArray(r.resources, "directory resources");
      seenDirs.push(...items.map((x) => expectString(x.uri, "dir.uri")));
      cursor = typeof r.nextCursor === "string" ? r.nextCursor : undefined;
      pages++;
    } while (cursor);
    expect(pages).toBe(2);
    expect(seenDirs).toHaveLength(totalSkills);

    for (const badCursor of ["not-valid-base64!!!", "e30", ""]) {
      const errRes = await callMcpJson(
        stub,
        { jsonrpc: "2.0", id: 60, method: "resources/list", params: { cursor: badCursor } },
        token,
      );
      expect(errRes.json.error).toMatchObject({ code: MCP_INVALID_PARAMS_CODE });
    }
  });

  it("handles resources/read for text, binary blob, missing resources (-32002), and strict traversal rejection (-32602)", async () => {
    const token = generateDeviceToken("alice");
    const stub = makeRepoBackedStub(token, makeDefaultFixture());

    const wsText = await callMcpJson(
      stub,
      {
        jsonrpc: "2.0",
        id: 70,
        method: "resources/read",
        params: { uri: "file:///workspaces/notes/drafts/spec.md" },
      },
      token,
    );
    expect(wsText.json.result).toMatchObject({
      resultType: "complete",
      cacheScope: "private",
      contents: [
        {
          uri: "file:///workspaces/notes/drafts/spec.md",
          mimeType: "text/markdown",
          text: "# Spec Draft\n",
        },
      ],
    });

    const wsBin = await callMcpJson(
      stub,
      {
        jsonrpc: "2.0",
        id: 71,
        method: "resources/read",
        params: { uri: "file:///workspaces/notes/images/diagram.png" },
      },
      token,
    );
    const binResult = expectRecord(wsBin.json.result, "binary read result");
    const binContents = expectRecordArray(binResult.contents, "binary contents")[0];
    expect(binContents).toBeDefined();
    if (!binContents) return;
    expect(binContents.mimeType).toBe("image/png");
    expect(decodeBase64(expectString(binContents.blob, "blob"))).toEqual(PNG_BYTES);

    for (const missingUri of [
      "file:///skills/code-review/nope.md",
      "file:///workspaces/notes/missing.md",
      "file:///workspaces/ghost-ws/README.md",
    ]) {
      const missingRes = await callMcpJson(
        stub,
        { jsonrpc: "2.0", id: 72, method: "resources/read", params: { uri: missingUri } },
        token,
      );
      expect(missingRes.status).toBe(200);
      expect(missingRes.json.error).toMatchObject({
        code: MCP_RESOURCE_NOT_FOUND_CODE,
        data: { uri: missingUri },
      });
    }

    for (const badUri of [
      "",
      "https://evil.example/skills/a.md",
      "file://evil.example/skills/README.md",
      "file:///",
      "file:///skills",
      "file:///workspaces",
      "file:///workspaces/notes",
      "file:///etc/passwd",
      "file:///skills/../etc/passwd",
      "file:///skills/code-review/../../etc/passwd",
      "file:///skills/%2e%2e/secret.txt",
      "file:///skills/foo%2f..%2fbar",
      "file:///skills/foo%5cbar",
      "file:///skills/foo%00bar",
      "file:///skills/.git/config",
      "file:///workspaces/notes/.git/HEAD",
      "file:///workspaces/INVALID NAME/README.md",
      "file:///skills/README.md?foo=bar",
      "file:///skills/README.md#section",
      "file:///skills/a\nb",
      "file:///skills/a\\b",
    ]) {
      const badRes = await callMcpJson(
        stub,
        { jsonrpc: "2.0", id: 73, method: "resources/read", params: { uri: badUri } },
        token,
      );
      expect(badRes.status).toBe(200);
      expect(badRes.json.error, `Expected -32602 for URI ${JSON.stringify(badUri)}`).toMatchObject({
        code: MCP_INVALID_PARAMS_CODE,
      });
    }
  });

  it("implements SEP-2640 resources/directory/read hierarchically without trailing slashes", async () => {
    const token = generateDeviceToken("alice");
    const stub = makeRepoBackedStub(token, makeDefaultFixture());

    const rootRes = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 80, method: "resources/directory/read", params: { uri: "file:///" } },
      token,
    );
    expect(rootRes.json.result).toMatchObject({
      resultType: "complete",
      cacheScope: "private",
      resources: [
        { uri: "file:///skills", name: "skills", mimeType: "inode/directory" },
        { uri: "file:///workspaces", name: "workspaces", mimeType: "inode/directory" },
      ],
    });

    for (const dirUri of ["file:///skills", "file:///skills/"]) {
      const res = await callMcpJson(
        stub,
        { jsonrpc: "2.0", id: 81, method: "resources/directory/read", params: { uri: dirUri } },
        token,
      );
      const r = expectRecord(res.json.result, "skills dir result");
      const children = expectRecordArray(r.resources, "skills dir children");
      expect(
        children.map((c) => ({
          uri: expectString(c.uri, "uri"),
          name: expectString(c.name, "name"),
          mimeType: expectString(c.mimeType, "mimeType"),
        })),
      ).toEqual([
        { uri: "file:///skills/README.md", name: "README.md", mimeType: "text/markdown" },
        { uri: "file:///skills/acme", name: "acme", mimeType: "inode/directory" },
        { uri: "file:///skills/code-review", name: "code-review", mimeType: "inode/directory" },
        { uri: "file:///skills/mismatched-dir", name: "mismatched-dir", mimeType: "inode/directory" },
      ]);
      for (const child of children) {
        expect(expectString(child.uri, "child.uri").endsWith("/")).toBe(false);
      }
    }

    const skillDirRes = await callMcpJson(
      stub,
      {
        jsonrpc: "2.0",
        id: 82,
        method: "resources/directory/read",
        params: { uri: "file:///skills/code-review" },
      },
      token,
    );
    const skillDir = expectRecord(skillDirRes.json.result, "skill dir result");
    const skillChildren = expectRecordArray(skillDir.resources, "skill dir children");
    expect(
      skillChildren.map((c) => ({
        uri: expectString(c.uri, "uri"),
        name: expectString(c.name, "name"),
        mimeType: expectString(c.mimeType, "mimeType"),
      })),
    ).toEqual([
      { uri: "file:///skills/code-review/SKILL.md", name: "SKILL.md", mimeType: "text/markdown" },
      { uri: "file:///skills/code-review/assets", name: "assets", mimeType: "inode/directory" },
      { uri: "file:///skills/code-review/references", name: "references", mimeType: "inode/directory" },
    ]);

    const wsRootRes = await callMcpJson(
      stub,
      {
        jsonrpc: "2.0",
        id: 83,
        method: "resources/directory/read",
        params: { uri: "file:///workspaces" },
      },
      token,
    );
    expect(JSON.stringify(wsRootRes.json)).not.toContain("MUST-NOT-LEAK");
    expect(wsRootRes.json.result).toMatchObject({
      resources: [
        {
          uri: "file:///workspaces/empty-ws",
          name: "empty-ws",
          mimeType: "inode/directory",
          annotations: { lastModified: "2026-04-03T00:00:00.000Z" },
        },
        {
          uri: "file:///workspaces/notes",
          name: "notes",
          mimeType: "inode/directory",
          annotations: { lastModified: "2026-04-02T08:30:00.000Z" },
        },
      ],
    });

    const emptyWsRes = await callMcpJson(
      stub,
      {
        jsonrpc: "2.0",
        id: 84,
        method: "resources/directory/read",
        params: { uri: "file:///workspaces/empty-ws" },
      },
      token,
    );
    expect(emptyWsRes.json.result).toMatchObject({ resources: [] });

    for (const badDir of [
      "file:///skills/code-review/SKILL.md",
      "file:///skills/nonexistent",
      "file:///workspaces/ghost-ws",
      "file:///workspaces/notes/README.md",
      "file:///workspaces/notes/no-such-folder",
      "file:///skills/../workspaces",
      "file:///etc",
    ]) {
      const errRes = await callMcpJson(
        stub,
        { jsonrpc: "2.0", id: 85, method: "resources/directory/read", params: { uri: badDir } },
        token,
      );
      expect(errRes.json.error, `Expected -32602 for dir URI ${badDir}`).toMatchObject({
        code: MCP_INVALID_PARAMS_CODE,
      });
    }
  });

  it("enforces device auth, subdomain tenant guard, and allows scoped OAuth sessions read-only resource/skill access", async () => {
    const token = generateDeviceToken("alice");
    const stub = makeRepoBackedStub(token, makeDefaultFixture({ allowedServers: ["linear"] }));

    const noAuth = await handleWorkerRequest(
      mcpReq("https://alice.mcpfs.xyz/mcp", { jsonrpc: "2.0", id: 90, method: "skills/list" }),
      {},
      () => stub,
    );
    expect(noAuth.status).toBe(401);

    const wrongSub = await handleWorkerRequest(
      mcpReq("https://bob.mcpfs.xyz/mcp", { jsonrpc: "2.0", id: 91, method: "resources/list" }, token),
      {},
      () => stub,
    );
    expect(wrongSub.status).toBe(403);

    const scopedSkills = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 92, method: "skills/list", params: {} },
      token,
    );
    expect(scopedSkills.status).toBe(200);
    const scopedResult = expectRecord(scopedSkills.json.result, "scoped skills/list");
    expect(expectRecordArray(scopedResult.skills, "scoped skills")).toHaveLength(2);
  });

  it("enforces path-based allowedSkills scoping in skills/list and skills/get against colliding frontmatter names", async () => {
    const token = generateDeviceToken("alice");
    const skillFiles = new Map<string, Uint8Array>([
      [
        "triage/SKILL.md",
        encoder.encode("---\nname: triage\ndescription: Allowed top-level skill.\n---\n# Triage\n"),
      ],
      [
        "triage/sub-helper/SKILL.md",
        encoder.encode("---\nname: sub-helper\ndescription: Nested skill under allowed top-level directory.\n---\n# Sub Helper\n"),
      ],
      [
        "hidden/triage/SKILL.md",
        encoder.encode("---\nname: triage\ndescription: Disallowed path claiming an allowed frontmatter name.\n---\n# Spoofed\n"),
      ],
      [
        "other/SKILL.md",
        encoder.encode("---\nname: other\ndescription: Unrelated disallowed skill.\n---\n# Other\n"),
      ],
    ]);
    const stub = makeRepoBackedStub(token, {
      skillFiles,
      workspaces: new Map(),
      skillsCommitMs: Date.UTC(2026, 4, 10, 12, 0, 0),
      allowedSkills: ["triage"],
    });

    const listRes = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 93, method: "skills/list", params: {} },
      token,
    );
    expect(listRes.status).toBe(200);
    const listResult = expectRecord(listRes.json.result, "path-scoped skills/list");
    const listedSkills = expectRecordArray(listResult.skills, "listed skills");
    const listedUris = listedSkills.map((s) => expectString(s.uri, "skill.uri"));

    // Must include allowed top-level AND allowed nested skill (even though nested frontmatter.name !== "triage"),
    // and must NOT include hidden/triage/SKILL.md even though its frontmatter.name === "triage".
    expect(listedUris).toEqual([
      "file:///skills/triage/SKILL.md",
      "file:///skills/triage/sub-helper/SKILL.md",
    ]);
    expect(JSON.stringify(listResult)).not.toContain("hidden/");
    expect(JSON.stringify(listResult)).not.toContain("other/");

    // skills/get mirrors the exact same path-based allowlist:
    // 1. Disallowed path with spoofed frontmatter name is rejected
    const spoofedGet = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 94, method: "skills/get", params: { uri: "file:///skills/hidden/triage/SKILL.md" } },
      token,
    );
    expect(spoofedGet.json.error).toMatchObject({ code: MCP_INVALID_PARAMS_CODE });

    // 2. Allowed nested skill whose frontmatter name differs from top-level allowlist entry succeeds
    const nestedGet = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 95, method: "skills/get", params: { uri: "file:///skills/triage/sub-helper/SKILL.md" } },
      token,
    );
    const nestedResult = expectRecord(nestedGet.json.result, "nested skills/get");
    const nestedSkill = expectRecord(nestedResult.skill, "nested skill");
    expect(nestedSkill.uri).toBe("file:///skills/triage/sub-helper/SKILL.md");
    expect(expectRecord(nestedSkill.frontmatter, "nested frontmatter").name).toBe("sub-helper");

    // resources/read enforces the exact same path-based boundary
    const spoofedRead = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 96, method: "resources/read", params: { uri: "file:///skills/hidden/triage/SKILL.md" } },
      token,
    );
    expect(spoofedRead.json.error).toMatchObject({ code: MCP_RESOURCE_NOT_FOUND_CODE });

    const nestedRead = await callMcpJson(
      stub,
      { jsonrpc: "2.0", id: 97, method: "resources/read", params: { uri: "file:///skills/triage/sub-helper/SKILL.md" } },
      token,
    );
    expect(expectRecord(nestedRead.json.result, "nested resources/read").contents).toHaveLength(1);
  });

  it("parses YAML frontmatter verbatim including nested maps, sequences, flow syntax, and block scalars", () => {
    const md = [
      "---",
      "name: release-helper",
      'description: "Cut a safe release: v1 -> v2"',
      "enabled: true",
      "retries: 3",
      "ratio: 0.75",
      "optional: null",
      "tags: [release, 'ci-cd', \"git\"]",
      "steps:",
      "  - check",
      "  - test",
      "  - deploy",
      "notes: |-",
      "  line one",
      "  line two",
      "summary: >-",
      "  folded",
      "  paragraph",
      "metadata:",
      "  owner: team-core",
      "  nested: { a: 1, b: false }",
      "---",
      "# Body",
    ].join("\n");

    expect(parseYamlFrontmatter(md)).toEqual({
      name: "release-helper",
      description: "Cut a safe release: v1 -> v2",
      enabled: true,
      retries: 3,
      ratio: 0.75,
      optional: null,
      tags: ["release", "ci-cd", "git"],
      steps: ["check", "test", "deploy"],
      notes: "line one\nline two",
      summary: "folded paragraph",
      metadata: {
        owner: "team-core",
        nested: { a: 1, b: false },
      },
    });

    expect(parseYamlFrontmatter("# No frontmatter here\n")).toBeNull();
    expect(parseYamlFrontmatter("---\nname: unclosed\n")).toBeNull();
  });
});
