import { HttpError, isRecord } from "./types.js";

export const INTERNAL_INCOMING_WEBHOOKS_PREFIX = "/internal/incoming-webhooks";
export const INCOMING_WEBHOOK_CALLBACK_PREFIX = "/api/webhooks/incoming/";
export const INCOMING_WEBHOOK_USER_ID_HEADER = "X-Mcpfs-Incoming-User-Id";
export const INCOMING_WEBHOOK_ORIGIN_HEADER = "X-Mcpfs-Incoming-Origin";
export const MAX_INCOMING_WEBHOOK_BODY_BYTES = 65_536;
export const MAX_INCOMING_WEBHOOK_SETUP_BYTES = 4_096;
const SIGNATURE_TOLERANCE_SECONDS = 300;
const MAX_SIGNATURES = 8;

export interface VerifiedIncomingWebhook {
  readonly deliveryId: string;
  readonly eventType: string;
  readonly bodyBytes: number;
}

export function isIncomingWebhookLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function buildIncomingWebhookCallbackUrl(origin: string, userId: string, id: string): string {
  const url = new URL(`${INCOMING_WEBHOOK_CALLBACK_PREFIX}${encodeURIComponent(id)}`, origin);
  if (isIncomingWebhookLoopbackHost(url.hostname)) url.searchParams.set("account", userId);
  return url.toString();
}

export function parseIncomingWebhookId(raw: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(raw)) {
    throw new HttpError(400, "Invalid incoming webhook identifier");
  }
  return raw;
}

function encodeBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function decodeBase64(raw: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length % 4 !== 0) return null;
  try {
    const bytes = Uint8Array.from(atob(raw), (char) => char.charCodeAt(0));
    return encodeBase64(bytes) === raw ? bytes : null;
  } catch {
    return null;
  }
}

export function generateIncomingWebhookSecret(): string {
  return `whsec_${encodeBase64(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/** Read incrementally: a missing or dishonest Content-Length cannot bypass the cap. */
export async function readBoundedIncomingWebhookBody(
  request: Request,
  maxBytes = MAX_INCOMING_WEBHOOK_BODY_BYTES,
): Promise<ArrayBuffer> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared)) throw new HttpError(400, "Invalid Content-Length");
    if (Number(declared) > maxBytes) throw new HttpError(413, "Incoming webhook payload too large");
  }
  if (!request.body) return new ArrayBuffer(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        // Cancellation must not delay the size rejection on a hostile stream.
        void reader.cancel().catch(() => {});
        throw new HttpError(413, "Incoming webhook payload too large");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}

function parseSignatureHeaders(headers: Headers, nowMs: number) {
  const deliveryId = headers.get("webhook-id") ?? "";
  const timestamp = headers.get("webhook-timestamp") ?? "";
  const rawSignatures = headers.get("webhook-signature") ?? "";
  if (
    !/^[A-Za-z0-9_-]{1,128}$/.test(deliveryId) ||
    !/^(0|[1-9]\d{0,11})$/.test(timestamp) ||
    rawSignatures.length > 1_024 ||
    Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS
  ) {
    throw new HttpError(401, "Invalid incoming webhook signature");
  }
  const tokens = rawSignatures.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > MAX_SIGNATURES) {
    throw new HttpError(401, "Invalid incoming webhook signature");
  }
  const signatures = tokens.flatMap((token) => {
    if (!token.startsWith("v1,")) return [];
    const signature = decodeBase64(token.slice(3));
    return signature?.byteLength === 32 ? [signature] : [];
  });
  if (signatures.length === 0) throw new HttpError(401, "Invalid incoming webhook signature");
  return { deliveryId, timestamp, signatures };
}

function normalizeIncomingWebhook(
  body: ArrayBuffer,
  deliveryId: string,
): VerifiedIncomingWebhook {
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch {
    throw new HttpError(400, "Incoming webhook payload must be a UTF-8 JSON object");
  }
  if (!isRecord(payload)) {
    throw new HttpError(400, "Incoming webhook payload must be a UTF-8 JSON object");
  }
  // Only a bounded machine-readable type label survives; no text, URLs, instructions,
  // sender-selected MCP methods, headers, or payload fields enter account events.
  const eventType = typeof payload.type === "string" && /^[a-z][a-z0-9._-]{0,95}$/.test(payload.type)
    ? payload.type
    : "event";
  return { deliveryId, eventType, bodyBytes: body.byteLength };
}

/** Standard Webhooks v1. Verify inside the Account DO so signing keys never leave it. */
export async function verifyIncomingWebhook(params: {
  readonly secret: string;
  readonly body: ArrayBuffer;
  readonly headers: Headers;
  readonly nowMs?: number;
}): Promise<VerifiedIncomingWebhook> {
  if (params.body.byteLength > MAX_INCOMING_WEBHOOK_BODY_BYTES) {
    throw new HttpError(413, "Incoming webhook payload too large");
  }
  const contentType = params.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new HttpError(415, "Incoming webhook requires application/json");
  }
  const { deliveryId, timestamp, signatures } = parseSignatureHeaders(params.headers, params.nowMs ?? Date.now());
  const keyBytes = params.secret.startsWith("whsec_") ? decodeBase64(params.secret.slice(6)) : null;
  if (!keyBytes || keyBytes.byteLength !== 32) {
    throw new HttpError(401, "Invalid incoming webhook signature");
  }
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const prefix = new TextEncoder().encode(`${deliveryId}.${timestamp}.`);
  const signedBytes = new Uint8Array(prefix.byteLength + params.body.byteLength);
  signedBytes.set(prefix);
  signedBytes.set(new Uint8Array(params.body), prefix.byteLength);
  for (const signature of signatures) {
    if (await crypto.subtle.verify("HMAC", key, signature, signedBytes)) {
      return normalizeIncomingWebhook(params.body, deliveryId);
    }
  }
  throw new HttpError(401, "Invalid incoming webhook signature");
}

export async function verifyAndNormalizeIncomingWebhook(params: {
  readonly secret: string;
  readonly request: Request;
  readonly nowMs?: number;
}): Promise<VerifiedIncomingWebhook> {
  const body = await readBoundedIncomingWebhookBody(params.request);
  return verifyIncomingWebhook({
    secret: params.secret,
    headers: params.request.headers,
    body,
    nowMs: params.nowMs,
  });
}
