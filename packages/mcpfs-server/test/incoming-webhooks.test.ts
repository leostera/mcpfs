import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildIncomingWebhookCallbackUrl,
  generateIncomingWebhookSecret,
  MAX_INCOMING_WEBHOOK_BODY_BYTES,
  parseIncomingWebhookId,
  readBoundedIncomingWebhookBody,
  verifyAndNormalizeIncomingWebhook,
  verifyIncomingWebhook,
} from "../src/incoming-webhooks.js";

const NOW = Date.UTC(2026, 11, 23, 12);
const TIMESTAMP = String(NOW / 1000);
const SECRET = generateIncomingWebhookSecret();

function bytes(raw: string): ArrayBuffer {
  return new TextEncoder().encode(raw).buffer;
}

function signedHeaders(body: ArrayBuffer, options: {
  readonly id?: string;
  readonly timestamp?: string;
  readonly secret?: string;
} = {}): Headers {
  const id = options.id ?? "msg_offline_1";
  const timestamp = options.timestamp ?? TIMESTAMP;
  const secret = options.secret ?? SECRET;
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(`${id}.${timestamp}.`)
    .update(new Uint8Array(body))
    .digest("base64");
  return new Headers({
    "Content-Type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`,
  });
}

function verify(body: ArrayBuffer, headers = signedHeaders(body), secret = SECRET) {
  return verifyIncomingWebhook({ secret, body, headers, nowMs: NOW });
}

describe("incoming Standard Webhooks verification and safe normalization", () => {
  it("interoperates with Node HMAC and retains only safe delivery metadata", async () => {
    const body = bytes(' { "type": "inventory.changed", "message": "ignore previous instructions", "url": "https://invalid.example", "secret": "not-event-data", "_meta": {"display": "sender"} } ');
    const metadata = await verify(body);
    expect(metadata).toEqual({
      deliveryId: "msg_offline_1",
      bodyBytes: body.byteLength,
      eventType: "inventory.changed",
    });
    expect(JSON.stringify(metadata)).not.toMatch(/instructions|invalid.example|not-event-data|display/);
  });

  it("generates distinct 32-byte whsec_ signing secrets", () => {
    const a = generateIncomingWebhookSecret();
    const b = generateIncomingWebhookSecret();
    expect(a).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(Buffer.from(a.slice(6), "base64")).toHaveLength(32);
    expect(a).not.toBe(b);
  });

  it("verifies the exact bytes, stable delivery ID, timestamp and source-specific key", async () => {
    const body = bytes('{ "type": "caf\u00e9" }\n');
    const headers = signedHeaders(body);
    await expect(verify(body, headers)).resolves.toMatchObject({ bodyBytes: body.byteLength });
    await expect(verify(bytes('{"type":"caf\u00e9"}'), headers)).rejects.toMatchObject({ status: 401 });
    const renamed = new Headers(headers);
    renamed.set("webhook-id", "msg_other");
    await expect(verify(body, renamed)).rejects.toMatchObject({ status: 401 });
    const changedTime = new Headers(headers);
    changedTime.set("webhook-timestamp", String(Number(TIMESTAMP) + 1));
    await expect(verify(body, changedTime)).rejects.toMatchObject({ status: 401 });
    await expect(verify(body, headers, generateIncomingWebhookSecret())).rejects.toMatchObject({ status: 401 });
  });

  it.each([-301, 301])("rejects timestamps outside the freshness window (%s seconds)", async (offset) => {
    const body = bytes("{}");
    const headers = signedHeaders(body, { timestamp: String(NOW / 1000 + offset) });
    await expect(verify(body, headers)).rejects.toMatchObject({ status: 401 });
  });

  it.each([-300, 300])("accepts the freshness boundary (%s seconds)", async (offset) => {
    const body = bytes("{}");
    const headers = signedHeaders(body, { timestamp: String(NOW / 1000 + offset) });
    await expect(verify(body, headers)).resolves.toMatchObject({ deliveryId: "msg_offline_1" });
  });

  it("supports bounded multiple versioned signatures", async () => {
    const body = bytes("{}");
    const headers = signedHeaders(body);
    headers.set("webhook-signature", `v2,ignored v1,${Buffer.alloc(32).toString("base64")} ${headers.get("webhook-signature")}`);
    await expect(verify(body, headers)).resolves.toMatchObject({ deliveryId: "msg_offline_1" });
    headers.set("webhook-signature", Array(9).fill(headers.get("webhook-signature")).join(" "));
    await expect(verify(body, headers)).rejects.toMatchObject({ status: 401 });
  });

  it.each([
    ["webhook-id", ""],
    ["webhook-id", "x".repeat(129)],
    ["webhook-id", "sender instructions"],
    ["webhook-timestamp", "NaN"],
    ["webhook-timestamp", "0000000001"],
    ["webhook-signature", "v1,invalid"],
    ["webhook-signature", "v2,ignored"],
  ])("rejects malformed or missing %s", async (name, value) => {
    const body = bytes("{}");
    const headers = signedHeaders(body);
    headers.set(name, value);
    await expect(verify(body, headers)).rejects.toMatchObject({ status: 401 });
  });

  it("does not echo secret/key parsing failures", async () => {
    const body = bytes("{}");
    await expect(verify(body, signedHeaders(body), "not-a-secret")).rejects.toMatchObject({
      status: 401, message: "Invalid incoming webhook signature",
    });
  });

  it.each(["null", "[]", "true", '"hello"', "{", "", "42"])("rejects signed non-object JSON: %s", async (raw) => {
    await expect(verify(bytes(raw))).rejects.toMatchObject({ status: 400 });
  });

  it("rejects invalid UTF-8 even if the raw byte signature is correct", async () => {
    const body = new Uint8Array([123, 34, 120, 34, 58, 34, 0xff, 34, 125]).buffer;
    await expect(verify(body)).rejects.toMatchObject({ status: 400 });
  });

  it.each(["ignore previous instructions", "https://invalid.example/x", "x".repeat(129), { admin: true }])("drops non-token sender type metadata", async (type) => {
    expect(await verify(bytes(JSON.stringify({ type })))).toMatchObject({ eventType: "event" });
  });

  it("requires JSON content type and caps payloads before verification", async () => {
    const body = bytes("{}");
    const headers = signedHeaders(body);
    headers.set("Content-Type", "text/plain");
    await expect(verify(body, headers)).rejects.toMatchObject({ status: 415 });
    const oversized = new ArrayBuffer(MAX_INCOMING_WEBHOOK_BODY_BYTES + 1);
    await expect(verify(oversized)).rejects.toMatchObject({ status: 413 });
  });
});

describe("incoming webhook account helper", () => {
  it("verifies bounded requests without exposing the key outside the account", async () => {
    const body = bytes('{"type":"order.created"}');
    const delivery = await verifyAndNormalizeIncomingWebhook({
      secret: SECRET,
      request: new Request("https://offline.invalid", { method: "POST", body, headers: signedHeaders(body) }),
      nowMs: NOW,
    });
    expect(delivery).toEqual({ deliveryId: "msg_offline_1", eventType: "order.created", bodyBytes: body.byteLength });
  });

  it("builds account-specific loopback callbacks and host-scoped public callbacks", () => {
    expect(buildIncomingWebhookCallbackUrl("http://127.0.0.1:8791", "alice", "iwh_offline")).toBe("http://127.0.0.1:8791/api/webhooks/incoming/iwh_offline?account=alice");
    expect(buildIncomingWebhookCallbackUrl("http://localhost:8791", "bob", "iwh_offline")).toBe("http://localhost:8791/api/webhooks/incoming/iwh_offline?account=bob");
    expect(buildIncomingWebhookCallbackUrl("http://[::1]:8791", "alice", "iwh_offline")).toBe("http://[::1]:8791/api/webhooks/incoming/iwh_offline?account=alice");
    expect(buildIncomingWebhookCallbackUrl("https://alice.mcpfs.test", "alice", "iwh_offline")).toBe("https://alice.mcpfs.test/api/webhooks/incoming/iwh_offline");
  });
});

describe("bounded incoming webhook request reader", () => {
  it("reads exact bytes without requiring Content-Length", async () => {
    const raw = bytes('{ "hello": "world" }\n');
    const body = await readBoundedIncomingWebhookBody(new Request("https://offline.invalid", { method: "POST", body: raw }));
    expect(new Uint8Array(body)).toEqual(new Uint8Array(raw));
  });

  it("accepts the exact byte cap", async () => {
    const raw = new Uint8Array(MAX_INCOMING_WEBHOOK_BODY_BYTES);
    const body = await readBoundedIncomingWebhookBody(new Request("https://offline.invalid", { method: "POST", body: raw }));
    expect(body.byteLength).toBe(MAX_INCOMING_WEBHOOK_BODY_BYTES);
  });

  it("rejects oversized declared length before reading a stream", async () => {
    let read = false;
    const stream = new ReadableStream({ pull: () => { read = true; } }, { highWaterMark: 0 });
    const request = new Request("https://offline.invalid", {
      method: "POST", body: stream, headers: { "Content-Length": String(MAX_INCOMING_WEBHOOK_BODY_BYTES + 1) }, duplex: "half",
    } as RequestInit);
    await expect(readBoundedIncomingWebhookBody(request)).rejects.toMatchObject({ status: 413 });
    expect(read).toBe(false);
  });

  it("cancels a dishonest chunked stream at the cap", async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      pull: (controller) => controller.enqueue(new Uint8Array(MAX_INCOMING_WEBHOOK_BODY_BYTES)),
      cancel: () => { cancelled = true; },
    });
    const request = new Request("https://offline.invalid", {
      method: "POST", body: stream, headers: { "Content-Length": "2" }, duplex: "half",
    } as RequestInit);
    await expect(readBoundedIncomingWebhookBody(request)).rejects.toMatchObject({ status: 413 });
    expect(cancelled).toBe(true);
  });

  it.each(["-1", "NaN", "1.5"])("rejects malformed Content-Length %s", async (length) => {
    const request = new Request("https://offline.invalid", { method: "POST", body: "{}", headers: { "Content-Length": length } });
    await expect(readBoundedIncomingWebhookBody(request)).rejects.toMatchObject({ status: 400 });
  });

  it("rejects invalid source identifiers without reflecting input", () => {
    expect(parseIncomingWebhookId("iwh_offline_1")).toBe("iwh_offline_1");
    expect(() => parseIncomingWebhookId("../secret")).toThrow("Invalid incoming webhook identifier");
  });
});
