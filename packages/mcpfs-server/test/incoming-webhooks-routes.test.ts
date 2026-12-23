import { describe, expect, it, vi } from "vitest";
import { handleWorkerRequest, type AccountStub } from "../src/index.js";
import {
  INCOMING_WEBHOOK_ORIGIN_HEADER,
  INCOMING_WEBHOOK_USER_ID_HEADER,
  INTERNAL_INCOMING_WEBHOOKS_PREFIX,
  MAX_INCOMING_WEBHOOK_BODY_BYTES,
  MAX_INCOMING_WEBHOOK_SETUP_BYTES,
} from "../src/incoming-webhooks.js";
import { generateDeviceToken } from "../src/secrets.js";

const ENV = { MCPFS_PUBLIC_DOMAIN: "mcpfs.test" };
const ORIGIN = "https://alice.mcpfs.test";
const TOKEN = generateDeviceToken("alice");

function fixture(scope: {
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
} = {}) {
  const requests: Request[] = [];
  const fetch = vi.fn(async (request: Request) => {
    requests.push(request);
    return Response.json({ accepted: true }, { headers: { "Cache-Control": "public, max-age=300" } });
  });
  const verifyDeviceToken = vi.fn(async (token: string) => token === TOKEN ? {
    deviceId: "offline-device", deviceName: "offline", userId: "alice", ...scope,
  } : null);
  // The routes only use these two account capabilities; missing methods fail loudly.
  const stub = { fetch, verifyDeviceToken } as unknown as AccountStub;
  const resolve = vi.fn((userId: string) => {
    if (userId !== "alice") throw new Error("Unexpected account");
    return stub;
  });
  const request = (path: string, init?: RequestInit, origin = ORIGIN) =>
    handleWorkerRequest(new Request(`${origin}${path}`, init), ENV, resolve);
  return { request, requests, fetch, verifyDeviceToken, resolve };
}

function deviceHeaders() { return { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }; }

describe("incoming webhook HTTP routes", () => {
  it("authenticates source create/list/revoke and forwards only trusted identity/origin", async () => {
    const f = fixture();
    for (const [path, method, internalPath] of [
      ["/api/events/sources", "GET", ""],
      ["/api/events/sources", "POST", ""],
      ["/api/events/sources/iwh_offline", "DELETE", "/iwh_offline"],
    ]) {
      const response = await f.request(path!, {
        method, headers: { ...deviceHeaders(), [INCOMING_WEBHOOK_USER_ID_HEADER]: "mallory" },
        ...(method === "POST" ? { body: '{ "name": "inventory" }' } : {}),
      }, "https://api.mcpfs.test");
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      const internal = f.requests.at(-1)!;
      expect(new URL(internal.url).pathname).toBe(`${INTERNAL_INCOMING_WEBHOOKS_PREFIX}${internalPath}`);
      expect(internal.method).toBe(method);
      expect(internal.headers.get(INCOMING_WEBHOOK_USER_ID_HEADER)).toBe("alice");
      expect(internal.headers.get(INCOMING_WEBHOOK_ORIGIN_HEADER)).toBe(ORIGIN);
      expect(internal.headers.get("Authorization")).toBeNull();
      if (method === "POST") expect(await internal.text()).toBe('{ "name": "inventory" }');
    }
  });

  it("rejects unauthenticated, revoked, and cross-account management", async () => {
    const f = fixture();
    expect((await f.request("/api/events/sources")).status).toBe(401);
    expect((await f.request("/api/events/sources", { headers: { Authorization: `Bearer ${generateDeviceToken("alice")}` } })).status).toBe(401);
    expect((await f.request("/api/events/sources", { headers: deviceHeaders() }, "https://bob.mcpfs.test")).status).toBe(403);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { allowedServers: [] },
    { allowedServers: ["inventory"] },
    { allowedSkills: ["notes"] },
    { allowedWorkspaces: ["project"] },
  ])("denies all scoped sessions management access: %s", async (scope) => {
    const f = fixture(scope);
    for (const method of ["GET", "POST", "DELETE"]) {
      const path = `/api/events/sources${method === "DELETE" ? "/iwh_offline" : ""}`;
      expect((await f.request(path, { method, headers: deviceHeaders() })).status).toBe(403);
    }
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("retains the cookie CSRF boundary for setup/revoke", async () => {
    const f = fixture();
    const headers = { Cookie: `mcpfs_session=${TOKEN}`, "Content-Type": "application/json" };
    expect((await f.request("/api/events/sources", { method: "POST", headers, body: "{}" })).status).toBe(403);
    expect((await f.request("/api/events/sources", { method: "POST", headers: { ...headers, Origin: "https://elsewhere.invalid" }, body: "{}" })).status).toBe(403);
    expect(f.fetch).not.toHaveBeenCalled();
    expect((await f.request("/api/events/sources", { method: "POST", headers: { ...headers, Origin: ORIGIN }, body: "{}" })).status).toBe(200);
    expect((await f.request("/api/events/sources/iwh_offline", { method: "DELETE", headers: { ...headers, Origin: ORIGIN } })).status).toBe(200);
  });

  it("bounds management input", async () => {
    const f = fixture();
    const response = await f.request("/api/events/sources", { method: "POST", headers: deviceHeaders(), body: "x".repeat(MAX_INCOMING_WEBHOOK_SETUP_BYTES + 1) });
    expect(response.status).toBe(413);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("routes public delivery solely by tenant and forwards exact bytes plus signing headers", async () => {
    const f = fixture();
    const body = new TextEncoder().encode('{ "type": "inventory.changed", "name": "caf\u00e9" }\n');
    const response = await f.request("/api/webhooks/incoming/iwh_offline", {
      method: "POST", body,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "webhook-id": "msg_offline", "webhook-timestamp": "1798027200", "webhook-signature": "v1,offline-fixture",
        Authorization: "Bearer untrusted-sender", Cookie: "secret=not-forwarded",
        [INCOMING_WEBHOOK_USER_ID_HEADER]: "mallory", [INCOMING_WEBHOOK_ORIGIN_HEADER]: "https://elsewhere.invalid",
        "X-Mcpfs-Incoming-Allowed-Servers": '["admin"]', "X-Sender-Instruction": "not-event-data",
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(f.verifyDeviceToken).not.toHaveBeenCalled();
    expect(f.resolve).toHaveBeenCalledExactlyOnceWith("alice");
    const internal = f.requests[0]!;
    expect(new URL(internal.url).pathname).toBe(`${INTERNAL_INCOMING_WEBHOOKS_PREFIX}/deliver/iwh_offline`);
    expect(new Uint8Array(await internal.arrayBuffer())).toEqual(body);
    expect(Object.fromEntries(internal.headers)).toEqual({
      "content-type": "application/json; charset=utf-8",
      "webhook-id": "msg_offline", "webhook-timestamp": "1798027200", "webhook-signature": "v1,offline-fixture",
      [INCOMING_WEBHOOK_USER_ID_HEADER.toLowerCase()]: "alice", [INCOMING_WEBHOOK_ORIGIN_HEADER.toLowerCase()]: ORIGIN,
    });
  });

  it.each(["https://mcpfs.test", "https://api.mcpfs.test", "http://127.0.0.1:8787", "https://elsewhere.invalid"])("rejects delivery without an account host: %s", async (origin) => {
    const f = fixture();
    expect((await f.request("/api/webhooks/incoming/iwh_offline", { method: "POST", body: "{}" }, origin)).status).toBe(404);
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it("accepts explicit account context only on exact loopback hosts", async () => {
    const f = fixture();
    expect((await f.request("/api/webhooks/incoming/iwh_offline?account=alice", { method: "POST", body: "{}" }, "http://127.0.0.1:8791")).status).toBe(200);
    expect(f.requests[0]!.headers.get(INCOMING_WEBHOOK_USER_ID_HEADER)).toBe("alice");
    expect(f.requests[0]!.headers.get(INCOMING_WEBHOOK_ORIGIN_HEADER)).toBe("http://127.0.0.1:8791");
    expect(f.verifyDeviceToken).not.toHaveBeenCalled();
    expect((await f.request("/api/webhooks/incoming/iwh_offline?account=alice", { method: "POST", body: "{}" }, "https://elsewhere.invalid")).status).toBe(404);
    expect((await f.request("/api/webhooks/incoming/iwh_offline?account=alice", { method: "POST", body: "{}" }, "https://api.mcpfs.test")).status).toBe(404);
    expect((await f.request("/api/webhooks/incoming/iwh_offline?account=alice", { method: "POST", body: "{}" }, "http://127.0.0.1.attacker.invalid")).status).toBe(404);
    expect((await f.request("/api/webhooks/incoming/iwh_offline?account=mallory", { method: "POST", body: "{}" })).status).toBe(200);
    expect(f.requests.at(-1)!.headers.get(INCOMING_WEBHOOK_USER_ID_HEADER)).toBe("alice");
    expect(f.resolve).toHaveBeenCalledTimes(2);
  });

  it("rejects oversized callbacks before resolving the account", async () => {
    const f = fixture();
    expect((await f.request("/api/webhooks/incoming/iwh_offline", { method: "POST", body: "x".repeat(MAX_INCOMING_WEBHOOK_BODY_BYTES + 1) })).status).toBe(413);
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it("uses explicit method policy and rejects invalid source IDs", async () => {
    const f = fixture();
    expect((await f.request("/api/events/sources", { method: "PUT" })).status).toBe(405);
    expect((await f.request("/api/webhooks/incoming/iwh_offline", { method: "GET" })).status).toBe(405);
    expect((await f.request("/api/events/sources/iwh_offline", { method: "POST" })).status).toBe(405);
    expect((await f.request("/api/webhooks/incoming/sender%20text", { method: "POST", body: "{}" })).status).toBe(400);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("exposes no public internal processing route", async () => {
    const f = fixture();
    expect((await f.request(`${INTERNAL_INCOMING_WEBHOOKS_PREFIX}/deliver/iwh_offline`, { method: "POST", body: "{}" })).status).toBe(404);
    expect(f.resolve).not.toHaveBeenCalled();
  });
});
