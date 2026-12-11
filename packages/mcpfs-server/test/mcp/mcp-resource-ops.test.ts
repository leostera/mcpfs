import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import {
  MCP_INVALID_PARAMS_CODE,
  MCP_OPERATION_NOT_SUPPORTED_CODE,
  MCP_PRECONDITION_FAILED_CODE,
  RESOURCE_OPS_EXTENSION_ID,
  RESOURCE_REVISION_META_KEY,
} from "../../src/account/mcp/resources";
import {
  assertNoSecretsInRepoContent,
  normalizeRepoRelativePath,
} from "../../src/account/repo-files";
import { handleWorkerRequest, type AccountStub } from "../../src/index";
import { generateDeviceToken } from "../../src/secrets";
import { HttpError, isRecord, type RepoFileEntry, type WorkspaceRepoInfo } from "../../src/types";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossyDecoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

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

async function callMcp(
  stub: AccountStub,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await handleWorkerRequest(
    new Request("https://alice.mcpfs.xyz/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    {},
    () => stub,
  );
  const parsed: unknown = await res.json();
  return { status: res.status, json: expectRecord(parsed, "JSON-RPC response") };
}

function makeStatefulStub(
  token: string,
  options?: { readonly allowedServers?: readonly string[] },
): {
  readonly stub: AccountStub;
  readonly workspaces: Map<string, Map<string, Uint8Array>>;
  readonly skills: Map<string, Uint8Array>;
} {
  const skills = new Map<string, Uint8Array>([["README.md", encoder.encode("# Skills\n")]]);
  const workspaces = new Map<string, Map<string, Uint8Array>>([
    ["notes", new Map<string, Uint8Array>([["README.md", encoder.encode("# Notes\n")]])],
  ]);
  let commitCounter = 1;
  let lastTimestampMs = Date.parse("2026-10-09T14:00:00.000Z");

  const unimplemented = async (): Promise<never> => {
    throw new Error("Unexpected stub method call");
  };

  async function toEntries(map: Map<string, Uint8Array>): Promise<RepoFileEntry[]> {
    const sorted = [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Promise.all(
      sorted.map(async ([path, bytes]): Promise<RepoFileEntry> => ({
        path,
        size: bytes.byteLength,
        isBinary: isBinaryBytes(bytes),
        sha256: await sha256HexBytes(bytes),
      })),
    );
  }

  const stub: AccountStub = {
    login: unimplemented,
    verifyDeviceToken: async (tok) =>
      tok === token
        ? {
            userId: "alice",
            deviceId: "dev-1",
            deviceName: "agent",
            ...(options?.allowedServers ? { allowedServers: options.allowedServers } : {}),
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
      value: [...workspaces.entries()].map(
        ([name, files]): WorkspaceRepoInfo => ({
          name,
          repo: `u-alice-ws-${name}`,
          remote: `https://artifacts.example/u-alice-ws-${name}.git`,
          token: "secret-git-token",
          expiresAt: "2030-01-01T00:00:00.000Z",
          lastCommit: { oid: "abc", message: "init", timestamp: lastTimestampMs },
          fileCount: files.size,
        }),
      ),
    }),
    ensureWorkspace: unimplemented,
    deleteWorkspace: unimplemented,
    repoFiles: async (_userId, action) => {
      if (action.scope === "github" || action.scope === "gitlab") {
        return { ok: false, status: 501, error: "unused" };
      }
      try {
        const filesMap =
          action.scope === "skills" ? skills : workspaces.get(action.workspace);
        if (!filesMap) {
          return {
            ok: false,
            status: 404,
            error: `Unknown workspace "${action.scope === "workspace" ? action.workspace : ""}"`,
            errorCode: "workspace_not_found",
          };
        }

        if (action.op === "list") {
          return {
            ok: true,
            value: {
              repo: "u-alice-skills",
              commit: `c${commitCounter}`,
              skills: [],
              files: await toEntries(filesMap),
              commits: [
                {
                  oid: `c${commitCounter}`,
                  shortOid: `c${commitCounter}`,
                  message: "commit",
                  author: "mcpfs",
                  timestamp: lastTimestampMs,
                },
              ],
            },
          };
        }

        if (action.op === "tree") {
          return {
            ok: true,
            value: {
              workspace: action.workspace,
              repo: `u-alice-ws-${action.workspace}`,
              commit: `c${commitCounter}`,
              files: await toEntries(filesMap),
              commits: [
                {
                  oid: `c${commitCounter}`,
                  shortOid: `c${commitCounter}`,
                  message: "commit",
                  author: "mcpfs",
                  timestamp: lastTimestampMs,
                },
              ],
            },
          };
        }

        if (action.op === "read") {
          const rel = normalizeRepoRelativePath(action.path);
          const bytes = filesMap.get(rel);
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
              sha256: await sha256HexBytes(bytes),
              lastModified: new Date(lastTimestampMs).toISOString(),
              commit: `c${commitCounter}`,
            },
          };
        }

        if (action.op === "write") {
          const rel = normalizeRepoRelativePath(action.input.path);
          const bytes =
            action.input.blobBase64 !== undefined
              ? decodeBase64(action.input.blobBase64)
              : encoder.encode(action.input.content);
          const scanText =
            action.input.blobBase64 !== undefined
              ? lossyDecoder.decode(bytes)
              : action.input.content;
          assertNoSecretsInRepoContent(rel, scanText, []);

          // Hierarchy conflict: target is a directory or ancestor is a file
          const keys = [...filesMap.keys()];
          if (keys.some((p) => p.startsWith(`${rel}/`))) {
            return {
              ok: false,
              status: 409,
              error: `Target "${rel}" is a directory`,
              errorCode: "operation_not_supported",
            };
          }
          const parts = rel.split("/");
          for (let i = 1; i < parts.length; i++) {
            const ancestor = parts.slice(0, i).join("/");
            if (filesMap.has(ancestor)) {
              return {
                ok: false,
                status: 409,
                error: `Ancestor "${ancestor}" is a regular file`,
                errorCode: "operation_not_supported",
              };
            }
          }

          const existing = filesMap.get(rel);
          const existingSha256 = existing ? await sha256HexBytes(existing) : null;
          const pre = action.input.precondition;
          if (pre?.mode === "if_none_match" && existingSha256 !== null) {
            return {
              ok: false,
              status: 412,
              error: `Resource already exists: ${rel}`,
              errorCode: "already_exists",
              extra: { currentRevision: `sha256:${existingSha256}` },
            };
          }
          if (pre?.mode === "if_match") {
            if (existingSha256 === null) {
              return {
                ok: false,
                status: 404,
                error: `File "${rel}" not found`,
                errorCode: "file_not_found",
              };
            }
            const currentRevision = `sha256:${existingSha256}`;
            if (currentRevision !== pre.expectedRevision) {
              return {
                ok: false,
                status: 412,
                error: "ifMatch mismatch",
                errorCode: "revision_mismatch",
                extra: { currentRevision },
              };
            }
          }

          filesMap.set(rel, bytes);
          commitCounter++;
          lastTimestampMs += 1000;
          const newSha256 = await sha256HexBytes(bytes);
          return {
            ok: true,
            value: {
              path: rel,
              size: bytes.byteLength,
              commit: `c${commitCounter}`,
              changed: true,
              sha256: newSha256,
              ...(existingSha256 !== null ? { previousSha256: existingSha256 } : {}),
              lastModified: new Date(lastTimestampMs).toISOString(),
            },
          };
        }

        if (action.op === "history") {
          return {
            ok: true,
            value: { path: action.path, commit: `c${commitCounter}`, commits: [] },
          };
        }

        if (action.op !== "delete") {
          return { ok: false, status: 501, error: "Unsupported test op" };
        }

        // Delete
        const rel = normalizeRepoRelativePath(action.path, {
          allowTrailingSlash: action.precondition === undefined,
        });
        const keys = [...filesMap.keys()];
        if (action.precondition) {
          const existing = filesMap.get(rel);
          if (!existing) {
            if (keys.some((p) => p.startsWith(`${rel}/`))) {
              return {
                ok: false,
                status: 409,
                error: `Deleting directory "${rel}" is not supported`,
                errorCode: "operation_not_supported",
              };
            }
            return { ok: false, status: 404, error: `File "${rel}" not found`, errorCode: "file_not_found" };
          }
          const prevSha = await sha256HexBytes(existing);
          const currentRevision = `sha256:${prevSha}`;
          if (currentRevision !== action.precondition.expectedRevision) {
            return {
              ok: false,
              status: 412,
              error: "ifMatch mismatch",
              errorCode: "revision_mismatch",
              extra: { currentRevision },
            };
          }
          filesMap.delete(rel);
          commitCounter++;
          lastTimestampMs += 1000;
          return {
            ok: true,
            value: {
              path: rel,
              deletedFiles: [rel],
              commit: `c${commitCounter}`,
              changed: true,
              previousSha256: prevSha,
            },
          };
        }
        return { ok: false, status: 500, error: "Unexpected delete without precondition" };
      } catch (err) {
        if (err instanceof HttpError) {
          return {
            ok: false,
            status: err.status,
            error: err.message,
            errorCode: err.errorCode,
            extra: err.extra,
          };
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

  return { stub, workspaces, skills };
}

describe("MCP Filesystems (io.modelcontextprotocol/resource-operations)", () => {
  it("advertises io.modelcontextprotocol/resource-operations with directoryRead: true", async () => {
    const token = generateDeviceToken("alice");
    const { stub } = makeStatefulStub(token);

    const init = await callMcp(stub, token, "initialize", { protocolVersion: "2026-07-28" });
    expect(init.status).toBe(200);
    expect(init.json.result).toMatchObject({
      capabilities: {
        resources: {},
        extensions: {
          "io.modelcontextprotocol/skills": { directoryRead: true },
          [RESOURCE_OPS_EXTENSION_ID]: { directoryRead: true },
        },
      },
    });

    const discover = await callMcp(stub, token, "server/discover", {});
    expect(discover.json.result).toMatchObject({
      capabilities: {
        extensions: {
          [RESOURCE_OPS_EXTENSION_ID]: { directoryRead: true },
        },
      },
    });
  });

  it("RO-CONFLICT-1: create-if-absent returns alreadyExists with currentRevision and leaves content untouched", async () => {
    const token = generateDeviceToken("alice");
    const { stub } = makeStatefulStub(token);
    const uri = "file:///workspaces/notes/plan.md";

    const c1 = await callMcp(stub, token, "resources/write", {
      uri,
      contents: { text: "a", mimeType: "text/markdown" },
      ifNoneMatch: "*",
    });
    const r1Res = expectRecord(c1.json.result, "create result");
    expect(r1Res.ttlMs).toBeUndefined();
    expect(r1Res.cacheScope).toBeUndefined();
    const r1 = expectString(r1Res.revision, "R1");
    expect(r1.length).toBeGreaterThan(0);
    expect(r1Res.changes).toEqual([{ uri, effect: "created", revision: r1 }]);

    const c2 = await callMcp(stub, token, "resources/write", {
      uri,
      contents: { text: "b", mimeType: "text/markdown" },
      ifNoneMatch: "*",
    });
    expect(c2.json.error).toMatchObject({
      code: MCP_PRECONDITION_FAILED_CODE,
      data: { uri, reason: "alreadyExists", currentRevision: r1 },
    });

    const st = await callMcp(stub, token, "resources/stat", { uri });
    expect(st.json.result).toMatchObject({
      resultType: "complete",
      revision: r1,
      ttlMs: 0,
      cacheScope: "private",
    });
  });

  it("RO-CONFLICT-2: full 9-step lost-update scenario across write, stat, read, and delete", async () => {
    const token = generateDeviceToken("alice");
    const { stub } = makeStatefulStub(token);
    const uri = "file:///workspaces/notes/shared.md";

    // 1. Create "0"
    const created = await callMcp(stub, token, "resources/write", {
      uri,
      contents: { text: "0" },
      ifNoneMatch: "*",
    });
    expect(created.json.error).toBeUndefined();

    // 2 & 3. Both sessions stat R1
    const statA = expectRecord((await callMcp(stub, token, "resources/stat", { uri })).json.result, "statA");
    const statB = expectRecord((await callMcp(stub, token, "resources/stat", { uri })).json.result, "statB");
    const r1 = expectString(statA.revision, "R1");
    expect(statB.revision).toBe(r1);

    // 4. Session A writes "0A" with ifMatch: R1 -> R2
    const writeA = expectRecord(
      (
        await callMcp(stub, token, "resources/write", {
          uri,
          contents: { text: "0A" },
          ifMatch: r1,
        })
      ).json.result,
      "writeA",
    );
    const r2 = expectString(writeA.revision, "R2");
    expect(r2).not.toBe(r1);
    expect(writeA.changes).toEqual([
      { uri, effect: "updated", previousRevision: r1, revision: r2 },
    ]);

    // 5. Session B writes "0B" with stale ifMatch: R1 -> -32010 revisionMismatch
    const writeBStale = await callMcp(stub, token, "resources/write", {
      uri,
      contents: { text: "0B" },
      ifMatch: r1,
    });
    expect(writeBStale.json.error).toMatchObject({
      code: MCP_PRECONDITION_FAILED_CODE,
      data: { uri, reason: "revisionMismatch", currentRevision: r2 },
    });

    // 6. Stat still R2
    const statCheck = expectRecord(
      (await callMcp(stub, token, "resources/stat", { uri })).json.result,
      "statCheck",
    );
    expect(statCheck.revision).toBe(r2);

    // 7. Session B retries "0AB" with ifMatch: R2 -> R3
    const writeBRetry = expectRecord(
      (
        await callMcp(stub, token, "resources/write", {
          uri,
          contents: { text: "0AB" },
          ifMatch: r2,
        })
      ).json.result,
      "writeBRetry",
    );
    const r3 = expectString(writeBRetry.revision, "R3");
    expect(writeBRetry.changes).toEqual([
      { uri, effect: "updated", previousRevision: r2, revision: r3 },
    ]);

    // Optional read check + _meta revision stamping
    const readRes = expectRecord(
      (await callMcp(stub, token, "resources/read", { uri })).json.result,
      "readRes",
    );
    const contents = expectRecordArray(readRes.contents, "contents");
    expect(contents[0]).toMatchObject({
      uri,
      text: "0AB",
      _meta: { [RESOURCE_REVISION_META_KEY]: r3 },
    });

    // 8. Stale delete with ifMatch: R1 fails
    const delStale = await callMcp(stub, token, "resources/delete", { uri, ifMatch: r1 });
    expect(delStale.json.error).toMatchObject({
      code: MCP_PRECONDITION_FAILED_CODE,
      data: { uri, reason: "revisionMismatch", currentRevision: r3 },
    });

    // 9. Resource still exists
    expect((await callMcp(stub, token, "resources/stat", { uri })).json.result).toMatchObject({
      revision: r3,
    });

    // Cleanup with valid delete -> changes + notFound afterwards
    const delOk = await callMcp(stub, token, "resources/delete", { uri, ifMatch: r3 });
    expect(delOk.json.result).toEqual({
      resultType: "complete",
      changes: [{ uri, effect: "deleted", previousRevision: r3 }],
    });
    const afterDel = await callMcp(stub, token, "resources/stat", { uri });
    expect(afterDel.json.error).toMatchObject({
      code: MCP_INVALID_PARAMS_CODE,
      data: { uri, reason: "notFound" },
    });
  });

  it("RO-CONFLICT-3: requires exactly one valid precondition on write and ifMatch on delete", async () => {
    const token = generateDeviceToken("alice");
    const { stub } = makeStatefulStub(token);
    const uri = "file:///workspaces/notes/strict.md";

    const c1 = expectRecord(
      (
        await callMcp(stub, token, "resources/write", {
          uri,
          contents: { text: "a" },
          ifNoneMatch: "*",
        })
      ).json.result,
      "create",
    );
    const r1 = expectString(c1.revision, "R1");

    const invalidWrites: Record<string, unknown>[] = [
      { uri, contents: { text: "b" } },
      { uri, contents: { text: "b" }, ifMatch: r1, ifNoneMatch: "*" },
      { uri, contents: { text: "b" }, ifNoneMatch: r1 },
      { uri, contents: { text: "b" }, ifMatch: "" },
    ];
    for (const params of invalidWrites) {
      const res = await callMcp(stub, token, "resources/write", params);
      expect(res.json.error).toMatchObject({ code: MCP_INVALID_PARAMS_CODE });
    }

    const delMissing = await callMcp(stub, token, "resources/delete", { uri });
    expect(delMissing.json.error).toMatchObject({ code: MCP_INVALID_PARAMS_CODE });

    // Unchanged
    expect((await callMcp(stub, token, "resources/stat", { uri })).json.result).toMatchObject({
      revision: r1,
    });
  });

  it("stamps revisions on directory/read file entries (not dirs), stats directories, and supports binary blob writes", async () => {
    const token = generateDeviceToken("alice");
    const { stub } = makeStatefulStub(token);

    const dirStatBefore = expectRecord(
      (await callMcp(stub, token, "resources/stat", { uri: "file:///workspaces/notes" })).json.result,
      "dirStatBefore",
    );
    expect(dirStatBefore.resource).toMatchObject({
      uri: "file:///workspaces/notes",
      name: "notes",
      mimeType: "inode/directory",
    });
    const dirRevBefore = expectString(dirStatBefore.revision, "dirRevBefore");

    // Binary blob write
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const written = expectRecord(
      (
        await callMcp(stub, token, "resources/write", {
          uri: "file:///workspaces/notes/assets/icon.png",
          contents: { blob: encodeBase64(png), mimeType: "image/png" },
          ifNoneMatch: "*",
        })
      ).json.result,
      "blob write",
    );
    const pngRev = expectString(written.revision, "pngRev");

    // Directory revision changes when direct children change
    const dirStatAfter = expectRecord(
      (await callMcp(stub, token, "resources/stat", { uri: "file:///workspaces/notes" })).json.result,
      "dirStatAfter",
    );
    expect(dirStatAfter.revision).not.toBe(dirRevBefore);

    // directory/read stamps _meta revision on files, omits _meta on subdirectories
    const dirList = expectRecord(
      (
        await callMcp(stub, token, "resources/directory/read", {
          uri: "file:///workspaces/notes",
        })
      ).json.result,
      "dirList",
    );
    const children = expectRecordArray(dirList.resources, "children");
    const readmeEntry = children.find((c) => c.uri === "file:///workspaces/notes/README.md");
    const assetsDir = children.find((c) => c.uri === "file:///workspaces/notes/assets");
    expect(readmeEntry?._meta).toBeDefined();
    expect(assetsDir?.mimeType).toBe("inode/directory");
    expect(assetsDir?._meta).toBeUndefined();

    // Child file revision matches stat & write
    const assetsList = expectRecord(
      (
        await callMcp(stub, token, "resources/directory/read", {
          uri: "file:///workspaces/notes/assets",
        })
      ).json.result,
      "assetsList",
    );
    const iconEntry = expectRecordArray(assetsList.resources, "assets").find(
      (c) => c.uri === "file:///workspaces/notes/assets/icon.png",
    );
    expect(iconEntry?._meta).toEqual({ [RESOURCE_REVISION_META_KEY]: pngRev });

    // Subdirectory stat returns inode/directory
    expect(
      (await callMcp(stub, token, "resources/stat", { uri: "file:///workspaces/notes/assets" }))
        .json.result,
    ).toMatchObject({
      resource: { uri: "file:///workspaces/notes/assets", name: "assets", mimeType: "inode/directory" },
    });
  });

  it("returns typed errors for invalidUri, notFound, notSupported, secret scan, and scoped device sessions", async () => {
    const token = generateDeviceToken("alice");
    const { stub } = makeStatefulStub(token);

    // invalidUri (-32602, reason: "invalidUri")
    for (const bad of ["plan.md", "file:///workspaces/notes/a/", "file:///workspaces/notes/../x"]) {
      const res = await callMcp(stub, token, "resources/stat", { uri: bad });
      expect(res.json.error).toMatchObject({
        code: MCP_INVALID_PARAMS_CODE,
        data: { reason: "invalidUri" },
      });
    }

    // directory/read typed error data (not a directory -> invalidUri, missing -> notFound)
    const dirOnFile = await callMcp(stub, token, "resources/directory/read", {
      uri: "file:///workspaces/notes/README.md",
    });
    expect(dirOnFile.json.error).toMatchObject({
      code: MCP_INVALID_PARAMS_CODE,
      data: { uri: "file:///workspaces/notes/README.md", reason: "invalidUri" },
    });
    const dirMissing = await callMcp(stub, token, "resources/directory/read", {
      uri: "file:///workspaces/notes/missing-dir",
    });
    expect(dirMissing.json.error).toMatchObject({
      code: MCP_INVALID_PARAMS_CODE,
      data: { uri: "file:///workspaces/notes/missing-dir", reason: "notFound" },
    });

    // notFound (-32602, reason: "notFound")
    const missingUri = "file:///workspaces/notes/does-not-exist.md";
    for (const [method, params] of [
      ["resources/stat", { uri: missingUri }],
      ["resources/write", { uri: missingUri, contents: { text: "x" }, ifMatch: "sha256:0000" }],
      ["resources/delete", { uri: missingUri, ifMatch: "sha256:0000" }],
    ] as const) {
      const res = await callMcp(stub, token, method, { ...params });
      expect(res.json.error).toMatchObject({
        code: MCP_INVALID_PARAMS_CODE,
        data: { uri: missingUri, reason: "notFound" },
      });
    }

    // notSupported (-32011, reason: "notSupported"): foreign scheme, foreign root, directory delete, ancestor-is-file
    for (const [method, params] of [
      ["resources/write", { uri: "file:///etc/hosts", contents: { text: "x" }, ifNoneMatch: "*" }],
      ["resources/write", { uri: "urn:example:plan", contents: { text: "x" }, ifNoneMatch: "*" }],
      ["resources/delete", { uri: "file:///etc/hosts", ifMatch: "1" }],
      ["resources/delete", { uri: "file:///workspaces/notes", ifMatch: "1" }],
      [
        "resources/write",
        { uri: "file:///workspaces/notes/README.md/child.md", contents: { text: "x" }, ifNoneMatch: "*" },
      ],
    ] as const) {
      const res = await callMcp(stub, token, method, { ...params });
      expect(res.json.error).toMatchObject({
        code: MCP_OPERATION_NOT_SUPPORTED_CODE,
        data: { reason: "notSupported" },
      });
    }

    // Secret scan blocks committing secrets via resources/write (text & blob)
    const secretText = await callMcp(stub, token, "resources/write", {
      uri: "file:///skills/leak/SKILL.md",
      contents: { text: "token=ghp_abcdefghijklmnopqrstuvwxyz1234567890" },
      ifNoneMatch: "*",
    });
    expect(secretText.json.error).toMatchObject({
      code: MCP_INVALID_PARAMS_CODE,
      data: { reason: "secret_detected" },
    });

    const secretBlob = await callMcp(stub, token, "resources/write", {
      uri: "file:///workspaces/notes/secret.bin",
      contents: { blob: encodeBase64(encoder.encode("AWS_SECRET=AKIAIOSFODNN7EXAMPLE")) },
      ifNoneMatch: "*",
    });
    expect(secretBlob.json.error).toMatchObject({
      code: MCP_INVALID_PARAMS_CODE,
      data: { reason: "secret_detected" },
    });

    // Scoped device session can stat, but cannot write or delete
    const scopedToken = generateDeviceToken("alice");
    const { stub: scopedStub } = makeStatefulStub(scopedToken, { allowedServers: ["linear"] });
    const scopedStat = await callMcp(scopedStub, scopedToken, "resources/stat", {
      uri: "file:///workspaces/notes/README.md",
    });
    expect(scopedStat.json.error).toBeUndefined();

    const scopedWrite = await callMcp(scopedStub, scopedToken, "resources/write", {
      uri: "file:///workspaces/notes/forbidden.md",
      contents: { text: "nope" },
      ifNoneMatch: "*",
    });
    expect(scopedWrite.json.error).toMatchObject({
      code: MCP_OPERATION_NOT_SUPPORTED_CODE,
      data: { reason: "notSupported" },
    });

    const scopedDel = await callMcp(scopedStub, scopedToken, "resources/delete", {
      uri: "file:///workspaces/notes/README.md",
      ifMatch: "sha256:abc",
    });
    expect(scopedDel.json.error).toMatchObject({
      code: MCP_OPERATION_NOT_SUPPORTED_CODE,
      data: { reason: "notSupported" },
    });
  });
});
