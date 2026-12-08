import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {},
}));

import { handleWorkerRequest, type AccountStub } from "../src/index";
import { generateDeviceToken } from "../src/secrets";
import { isRecord } from "../src/types";

function makeStub(overrides: Partial<AccountStub>): AccountStub {
  const unimplemented = () => {
    throw new Error("Unexpected stub method call");
  };
  return {
    login: unimplemented,
    verifyDeviceToken: unimplemented,
    revokeSession: unimplemented,
    revokeAllSessions: unimplemented,
    bootstrap: unimplemented,
    listServers: unimplemented,
    upsertServer: unimplemented,
    deleteServer: unimplemented,
    syncNow: unimplemented,
    enqueueSync: unimplemented,
    getSyncOperation: unimplemented,
    listWorkspaces: unimplemented,
    ensureWorkspace: unimplemented,
    deleteWorkspace: unimplemented,
    invokeTool: unimplemented,
    ...overrides,
  };
}

function makeResolver(stubsByName: Map<string, AccountStub>) {
  const routedNames: string[] = [];
  const resolve = (userId: string): AccountStub => {
    routedNames.push(userId);
    const stub = stubsByName.get(userId);
    if (!stub) {
      throw new Error(`Unexpected AccountDO name: ${userId}`);
    }
    return stub;
  };
  return { resolve, routedNames };
}

describe("Worker O(1) AccountDO routing and v2 wire contract", () => {
  it("routes device tokens directly to AccountDO(userId) without any central DB", async () => {
    const userId = "alice@example.com";
    const token = generateDeviceToken(userId);
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async (tok: string) =>
        tok === token ? { deviceId: "dev-1", deviceName: "macbook", userId } : null,
      ),
      bootstrap: vi.fn(async () => ({
        ok: true as const,
        value: {
          userId,
          serversRepo: {
            name: "u-alice-servers",
            remote: "https://r/s",
            token: "t1",
            expiresAt: "2030-01-01T00:00:00Z",
            commit: "abc",
          },
          skillsRepo: {
            name: "u-alice-skills",
            remote: "https://r/k",
            token: "t2",
            expiresAt: "2030-01-01T00:00:00Z",
          },
          workspaces: [],
          servers: [],
        },
      })),
    });
    const { resolve, routedNames } = makeResolver(new Map([[userId, stub]]));

    const whoamiRes = await handleWorkerRequest(
      new Request("https://mcpfs.example.com/api/whoami", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      {},
      resolve,
    );
    expect(whoamiRes.status).toBe(200);
    expect(await whoamiRes.json()).toEqual({
      ok: true,
      userId,
      authMode: "device-token",
      deviceId: "dev-1",
    });

    const bootRes = await handleWorkerRequest(
      new Request("https://mcpfs.example.com/api/bootstrap", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      {},
      resolve,
    );
    expect(bootRes.status).toBe(200);
    const bootJson: unknown = await bootRes.json();
    expect(isRecord(bootJson) && bootJson.userId).toBe(userId);
    expect(routedNames).toEqual([userId, userId]);
  });

  it("rejects invalid/revoked mcpfs_dev_ tokens with 401 even on loopback without falling through to local-dev", async () => {
    const userId = "local-dev";
    const revokedToken = generateDeviceToken(userId);
    const stub = makeStub({
      verifyDeviceToken: vi.fn(async () => null),
    });
    const { resolve } = makeResolver(new Map([[userId, stub]]));

    const res = await handleWorkerRequest(
      new Request("http://127.0.0.1:8787/api/whoami", {
        headers: { Authorization: `Bearer ${revokedToken}` },
      }),
      {},
      resolve,
    );
    expect(res.status).toBe(401);
  });

  it("enforces device-token-only auth on /api/bootstrap, /api/workspaces, and /api/rpc", async () => {
    const { resolve } = makeResolver(new Map());
    for (const [method, path] of [
      ["GET", "/api/bootstrap"],
      ["GET", "/api/workspaces"],
      ["POST", "/api/workspaces/demo"],
      ["DELETE", "/api/workspaces/demo"],
      ["POST", "/api/rpc"],
    ] as const) {
      const res = await handleWorkerRequest(
        new Request(`http://127.0.0.1:8787${path}`, { method }),
        {},
        resolve,
      );
      expect(res.status).toBe(401);
    }
  });

  it("handles POST /api/login, POST /api/sync?async=1, and DELETE /api/sessions", async () => {
    const stub = makeStub({
      login: vi.fn(async (uid: string, deviceName: string) => ({
        ok: true as const,
        value: {
          userId: uid,
          deviceId: "dev-99",
          deviceName,
          token: generateDeviceToken(uid),
          expiresAt: "2030-01-01T00:00:00Z",
        },
      })),
      enqueueSync: vi.fn(async () => ({
        ok: true as const,
        value: { operationId: "op-1", configVersion: 2 },
      })),
      revokeAllSessions: vi.fn(async () => ({ revoked: 3 })),
    });
    const { resolve } = makeResolver(new Map([["local-dev", stub]]));

    const loginRes = await handleWorkerRequest(
      new Request("http://127.0.0.1:8787/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceName: "studio" }),
      }),
      {},
      resolve,
    );
    expect(loginRes.status).toBe(200);
    const loginBody: unknown = await loginRes.json();
    expect(isRecord(loginBody)).toBe(true);
    if (isRecord(loginBody)) {
      expect(loginBody.userId).toBe("local-dev");
      expect(loginBody.deviceId).toBe("dev-99");
      expect(loginBody.deviceName).toBe("studio");
      expect(loginBody.apiUrl).toBe("http://127.0.0.1:8787");
    }

    const asyncSyncRes = await handleWorkerRequest(
      new Request("http://127.0.0.1:8787/api/sync?async=1", { method: "POST" }),
      {},
      resolve,
    );
    expect(asyncSyncRes.status).toBe(202);
    expect(await asyncSyncRes.json()).toEqual({ operationId: "op-1", configVersion: 2 });

    const revokeRes = await handleWorkerRequest(
      new Request("http://127.0.0.1:8787/api/sessions", { method: "DELETE" }),
      {},
      resolve,
    );
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toEqual({ revoked: 3 });
  });
});
