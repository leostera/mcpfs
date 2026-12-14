import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import { handleWorkerRequest, type AccountStub } from "../../src/index.js";
import { projectCodeMode } from "../../src/projection/projector.js";
import {
  sanitizeUploadHeaders,
  validateSameOriginUploadUrl,
} from "../../src/account/upstream-uploads.js";
import { generateDeviceToken } from "../../src/secrets.js";
import {
  MAX_RPC_TIMEOUT_MS,
  parseRpcCallInput,
  type DiscoveredServer,
  type RpcCallInput,
  type UpstreamUploadRequest,
} from "../../src/types.js";

const decoder = new TextDecoder();

function fileText(
  files: ReadonlyArray<{ readonly path: string; readonly content: Uint8Array }>,
  relPath: string,
): string {
  const found = files.find((f) => f.path === relPath);
  if (!found) {
    throw new Error(`Expected projected file "${relPath}"`);
  }
  return decoder.decode(found.content);
}

function makeStub(overrides: Partial<AccountStub>): AccountStub {
  const unimplemented = async (): Promise<never> => {
    throw new Error("Unexpected stub call");
  };
  return {
    login: unimplemented,
    verifyDeviceToken: unimplemented,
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
    agents: unimplemented,
    providers: unimplemented,
    invokeTool: unimplemented,
    listAuditCalls: unimplemented,
    getAuditCall: unimplemented,
    queryToolCatalog: unimplemented,
    ...overrides,
  };
}

describe("Per-call RPC timeoutMs & authenticated file uploads", () => {
  it("parses and validates timeoutMs on parseRpcCallInput and POST /api/rpc", async () => {
    expect(parseRpcCallInput({ server: "axo", tool: "elicitation_create", arguments: {}, timeoutMs: 315_000 })).toEqual({
      server: "axo",
      tool: "elicitation_create",
      arguments: {},
      timeoutMs: 315_000,
    });
    expect(() =>
      parseRpcCallInput({ server: "axo", tool: "x", timeoutMs: MAX_RPC_TIMEOUT_MS + 1 }),
    ).toThrow();
    expect(() => parseRpcCallInput({ server: "axo", tool: "x", timeoutMs: 500 })).toThrow();

    const token = generateDeviceToken("alice");
    const seen: RpcCallInput[] = [];
    const stub = makeStub({
      verifyDeviceToken: async (tok) =>
        tok === token ? { userId: "alice", deviceId: "d1", deviceName: "mbp" } : null,
      invokeTool: async (_userId, input) => {
        seen.push(input);
        return { ok: true, value: { content: [{ type: "text", text: "ok" }] } };
      },
    });

    const res = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/rpc", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          server: "axo",
          tool: "elicitation_create",
          arguments: { timeoutMs: 300_000 },
          timeoutMs: 315_000,
        }),
      }),
      {},
      () => stub,
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual([
      {
        server: "axo",
        tool: "elicitation_create",
        arguments: { timeoutMs: 300_000 },
        timeoutMs: 315_000,
      },
    ]);
  });

  it("enforces same-origin upload URLs and rejects forbidden caller headers", () => {
    expect(
      validateSameOriginUploadUrl(
        "https://mcp.clank.im/uploads/abc123",
        "https://mcp.clank.im/mcp",
      ).toString(),
    ).toBe("https://mcp.clank.im/uploads/abc123");

    expect(() =>
      validateSameOriginUploadUrl("https://evil.example/uploads/abc123", "https://mcp.clank.im/mcp"),
    ).toThrow(/origin/i);

    expect(() =>
      validateSameOriginUploadUrl("http://mcp.clank.im/uploads/abc123", "https://mcp.clank.im/mcp"),
    ).toThrow(/https/i);

    expect(() =>
      validateSameOriginUploadUrl(
        "https://user:pass@mcp.clank.im/uploads/abc123",
        "https://mcp.clank.im/mcp",
      ),
    ).toThrow(/credentials/i);

    expect(() =>
      sanitizeUploadHeaders({ Authorization: "Bearer spoofed" }, { Authorization: "Bearer real" }),
    ).toThrow(/not allowed/i);

    expect(() =>
      sanitizeUploadHeaders({ "CF-Access-Client-Id": "spoof" }, {}),
    ).toThrow(/not allowed/i);

    expect(
      sanitizeUploadHeaders(
        { "Content-Type": "image/png", "Content-Length": "12" },
        { Authorization: "Bearer real-token" },
      ),
    ).toEqual({
      "Content-Type": "image/png",
      "Content-Length": "12",
      Authorization: "Bearer real-token",
    });
  });

  it("forwards POST /api/uploads with raw binary payload and required headers", async () => {
    const token = generateDeviceToken("alice");
    const captured: UpstreamUploadRequest[] = [];
    const stub = makeStub({
      verifyDeviceToken: async (tok) =>
        tok === token
          ? { userId: "alice", deviceId: "d1", deviceName: "mbp", allowedServers: ["clankmail"] }
          : null,
      invokeUpload: async (_userId, input) => {
        captured.push(input);
        return {
          ok: true,
          value: { status: 201, contentType: "application/json", body: '{"stored":true}' },
        };
      },
    });

    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const res = await handleWorkerRequest(
      new Request("https://alice.mcpfs.xyz/api/uploads", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
          "X-MCPFS-Server": "clankmail",
          "X-MCPFS-Upload-Url": "https://mcp.clank.im/uploads/deadbeef",
          "X-MCPFS-Upload-Method": "PUT",
          "X-MCPFS-Upload-Headers": JSON.stringify({ "Content-Type": "image/png" }),
        },
        body: payload,
      }),
      {},
      () => stub,
    );
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('{"stored":true}');
    expect(captured).toHaveLength(1);
    expect(captured[0]?.server).toBe("clankmail");
    expect(captured[0]?.uploadUrl).toBe("https://mcp.clank.im/uploads/deadbeef");
    expect(captured[0]?.method).toBe("PUT");
    expect(captured[0]?.headers).toEqual({ "Content-Type": "image/png" });
    expect(Array.from(new Uint8Array(captured[0]?.body ?? new ArrayBuffer(0)))).toEqual([1, 2, 3, 4, 5]);
  });

  it("projects uploadMCPFile in client.ts, options?: CallMCPToolOptions on tools, and uploadFile on servers with files_upload_prepare", () => {
    const servers: DiscoveredServer[] = [
      {
        name: "clankmail",
        url: "https://mcp.clank.im/mcp",
        hasResources: true,
        tools: [
          {
            name: "files_upload_prepare",
            description: "Prepare file upload",
            inputSchema: {
              type: "object",
              properties: {
                sha256: { type: "string" },
                size: { type: "number" },
                name: { type: "string" },
              },
              required: ["sha256", "size", "name"],
            },
          },
          {
            name: "elicitation_create",
            description: "Ask human",
            inputSchema: { type: "object", properties: { timeoutMs: { type: "number" } } },
          },
        ],
        resources: [],
        resourceTemplates: [
          { uriTemplate: "clankmail://attachments/{sha256}", name: "Clankmail attachment" },
        ],
      },
    ];

    const proj = projectCodeMode({ servers });
    const clientTs = fileText(proj.files, "client.ts");
    expect(clientTs).toContain("export interface CallMCPToolOptions");
    expect(clientTs).toContain("export async function uploadMCPFileBytes(");
    expect(clientTs).toContain("export async function uploadMCPFile(");
    expect(clientTs).toContain("resolveEffectiveTimeoutMs");

    const toolTs = fileText(proj.files, "servers/clankmail/elicitationCreate.ts");
    expect(toolTs).toContain("options?: CallMCPToolOptions");

    const resourcesTs = fileText(proj.files, "servers/clankmail/resources.ts");
    expect(resourcesTs).toContain("export async function uploadFile(");
    expect(resourcesTs).toContain('uploadMCPFile("clankmail"');

    const indexTs = fileText(proj.files, "servers/clankmail/index.ts");
    expect(indexTs).toContain("uploadFile");
    expect(indexTs).toContain("UploadMCPFileOptions");
  });
});
