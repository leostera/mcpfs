import { McpRpcError } from "./mcp-client.js";
import {
  HttpError,
  isRecord,
  type McpContentBlock,
  type McpResource,
  type McpResourceContent,
  type McpResourceTemplate,
  type McpToolCallResult,
  type ProjectedFile,
  type UpstreamResourceResult,
} from "./types.js";

export const DEVICE_TOKEN_PREFIX = "mcpfs_dev_";
export const ACTIVITY_ID_PREFIX = "act_";
export const ACTIVITY_ID_RE = /^act_[0-9A-Za-z]{22}$/;
const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE62_UNBIASED_LIMIT = 248; // 62 * 4
export const MIN_REDACT_SECRET_LENGTH = 12;
export const REDACTION_PLACEHOLDER = "[REDACTED]";

const DEV_LOOPBACK_FALLBACK_KEY = "mcpfs-local-dev-insecure-fallback-key-v1-do-not-use-in-prod";
const ENVELOPE_HKDF_INFO = "mcpfs:envelope:kek:v1";
const AUTH_SCHEME_RE = /^(?:Bearer|Basic|Token|ApiKey|Digest)\s+(.+)$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const lenientDecoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });

export interface EncryptedEnvelope {
  readonly v: 1;
  readonly alg: "AES-256-GCM";
  readonly dekIv: string;
  readonly wrappedDek: string;
  readonly iv: string;
  readonly ct: string;
}

export interface ParsedDeviceToken {
  readonly userId: string;
  readonly fullToken: string;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

export function base64Decode(input: string): Uint8Array<ArrayBuffer> {
  const binary = atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(input: string): Uint8Array<ArrayBuffer> {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return base64Decode(normalized + pad);
}

/**
 * Generate a Stripe-style base62 activity ID (`act_<22 base62 chars>`, ~131 bits entropy)
 * using unbiased rejection sampling over `crypto.getRandomValues`.
 */
export function generateActivityId(): string {
  const chars: string[] = [];
  const buf = new Uint8Array(32);
  while (chars.length < 22) {
    crypto.getRandomValues(buf);
    for (const byte of buf) {
      if (byte < BASE62_UNBIASED_LIMIT) {
        chars.push(BASE62_ALPHABET[byte % 62] ?? "0");
        if (chars.length === 22) break;
      }
    }
  }
  return `${ACTIVITY_ID_PREFIX}${chars.join("")}`;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBufferView(encoder.encode(value)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Derive a deterministic, collision-resistant Artifacts repo slug for a userId.
 * Format: `<clean-prefix-max-16>-<8-hex-sha256>` (max 25 chars), leaving ample
 * headroom for `u-<slug>-ws-<workspace>` within 63-char repo name limits.
 */
export async function computeUserSlug(userId: string): Promise<string> {
  const hash = await sha256Hex(userId);
  const hash8 = hash.slice(0, 8);
  const cleaned = userId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16)
    .replace(/-+$/, "");
  const prefix = cleaned || "user";
  return `${prefix}-${hash8}`;
}

/**
 * Generate a self-routing device token:
 * `mcpfs_dev_<base64url(userId)>.<32-random-bytes-base64url>`
 */
export function generateDeviceToken(userId: string): string {
  if (!userId || userId.length > 256 || /[\r\n\0]/.test(userId)) {
    throw new HttpError(400, "Invalid userId for device token generation");
  }
  const userPart = base64UrlEncode(encoder.encode(userId));
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const secretPart = base64UrlEncode(randomBytes);
  return `${DEVICE_TOKEN_PREFIX}${userPart}.${secretPart}`;
}

export function isDeviceTokenFormat(token: string): boolean {
  return token.startsWith(DEVICE_TOKEN_PREFIX);
}

/**
 * Parse a device token for O(1) McpfsAccount routing without touching storage.
 * Returns null if the token is malformed. Cryptographic verification happens
 * inside McpfsAccount via SHA-256 lookup against `device_sessions`.
 */
export function parseDeviceToken(token: string): ParsedDeviceToken | null {
  if (!token.startsWith(DEVICE_TOKEN_PREFIX)) return null;
  const rest = token.slice(DEVICE_TOKEN_PREFIX.length);
  const parts = rest.split(".");
  if (parts.length !== 2) return null;
  const [userPart, secretPart] = parts;
  if (!userPart || !secretPart) return null;
  if (!BASE64URL_RE.test(userPart) || !BASE64URL_RE.test(secretPart)) return null;

  let secretBytes: Uint8Array;
  try {
    secretBytes = base64UrlDecode(secretPart);
  } catch {
    return null;
  }
  if (secretBytes.byteLength !== 32) return null;

  let userId: string;
  try {
    userId = decoder.decode(base64UrlDecode(userPart));
  } catch {
    return null;
  }
  if (!userId || userId.length > 256 || /[\r\n\0]/.test(userId)) {
    return null;
  }
  return { userId, fullToken: token };
}

/**
 * Resolve master encryption key material.
 * Fails closed (503) on non-loopback hosts when MCPFS_MASTER_KEY is missing.
 */
export function resolveMasterKeyMaterial(masterKeyEnv: string | undefined, hostname: string): string {
  const configured = masterKeyEnv?.trim() ?? "";
  if (configured.length > 0) {
    if (configured.length < 16) {
      throw new HttpError(503, "MCPFS_MASTER_KEY must be at least 16 characters");
    }
    return configured;
  }
  if (isLoopbackHostname(hostname)) {
    return DEV_LOOPBACK_FALLBACK_KEY;
  }
  throw new HttpError(
    503,
    "MCPFS_MASTER_KEY is not configured; refusing to store or read secrets without an encryption key",
  );
}

async function deriveKek(masterKeyMaterial: string, accountId: string): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey(
    "raw",
    toArrayBufferView(encoder.encode(masterKeyMaterial)),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBufferView(encoder.encode(`mcpfs:account:${accountId}`)),
      info: toArrayBufferView(encoder.encode(ENVELOPE_HKDF_INFO)),
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * AES-256-GCM envelope encryption for upstream MCP server headers at rest.
 * Generates a unique random 256-bit DEK per record, wraps it with a per-account
 * HKDF-derived KEK, and binds AAD to `(accountId, serverName)`.
 */
export async function encryptJsonEnvelope(params: {
  payload: unknown;
  purpose: string;
  accountId: string;
  serverName: string;
  masterKeyMaterial: string;
}): Promise<string> {
  const { payload, purpose, accountId, serverName, masterKeyMaterial } = params;
  const kek = await deriveKek(masterKeyMaterial, accountId);

  const rawDek = new Uint8Array(32);
  crypto.getRandomValues(rawDek);
  const dekIv = new Uint8Array(12);
  crypto.getRandomValues(dekIv);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);

  const dekAad = toArrayBufferView(encoder.encode(`dek:${accountId}:${serverName}`));
  const wrappedDekBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: dekIv, additionalData: dekAad },
    kek,
    rawDek,
  );

  const dekKey = await crypto.subtle.importKey(
    "raw",
    rawDek,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );

  const dataAad = toArrayBufferView(encoder.encode(`${purpose}:${accountId}:${serverName}`));
  const plaintext = toArrayBufferView(encoder.encode(JSON.stringify(payload)));
  const ctBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: dataAad },
    dekKey,
    plaintext,
  );

  const envelope: EncryptedEnvelope = {
    v: 1,
    alg: "AES-256-GCM",
    dekIv: base64Encode(dekIv),
    wrappedDek: base64Encode(new Uint8Array(wrappedDekBuf)),
    iv: base64Encode(iv),
    ct: base64Encode(new Uint8Array(ctBuf)),
  };
  return JSON.stringify(envelope);
}

export async function decryptJsonEnvelope(params: {
  envelopeJson: string;
  purpose: string;
  accountId: string;
  serverName: string;
  masterKeyMaterial: string;
}): Promise<unknown> {
  const { envelopeJson, purpose, accountId, serverName, masterKeyMaterial } = params;
  let parsed: unknown;
  try {
    parsed = JSON.parse(envelopeJson);
  } catch {
    throw new HttpError(500, "Stored credential envelope is corrupted");
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    parsed.alg !== "AES-256-GCM" ||
    typeof parsed.dekIv !== "string" ||
    typeof parsed.wrappedDek !== "string" ||
    typeof parsed.iv !== "string" ||
    typeof parsed.ct !== "string"
  ) {
    throw new HttpError(500, "Unsupported or malformed credential envelope");
  }

  const kek = await deriveKek(masterKeyMaterial, accountId);
  const dekAad = toArrayBufferView(encoder.encode(`dek:${accountId}:${serverName}`));
  const dataAad = toArrayBufferView(encoder.encode(`${purpose}:${accountId}:${serverName}`));

  let rawDekBuf: ArrayBuffer;
  try {
    rawDekBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64Decode(parsed.dekIv), additionalData: dekAad },
      kek,
      base64Decode(parsed.wrappedDek),
    );
  } catch {
    throw new HttpError(
      500,
      "Failed to unwrap stored credential key (master key mismatch or tampering)",
    );
  }

  const dekKey = await crypto.subtle.importKey(
    "raw",
    rawDekBuf,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );

  let plaintextBuf: ArrayBuffer;
  try {
    plaintextBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64Decode(parsed.iv), additionalData: dataAad },
      dekKey,
      base64Decode(parsed.ct),
    );
  } catch {
    throw new HttpError(500, `Failed to decrypt stored ${purpose} envelope`);
  }

  return JSON.parse(decoder.decode(new Uint8Array(plaintextBuf)));
}

export async function encryptHeaders(params: {
  headers: Record<string, string>;
  accountId: string;
  serverName: string;
  masterKeyMaterial: string;
}): Promise<string> {
  return encryptJsonEnvelope({
    payload: params.headers,
    purpose: "headers",
    accountId: params.accountId,
    serverName: params.serverName,
    masterKeyMaterial: params.masterKeyMaterial,
  });
}

/**
 * Decrypt an AES-256-GCM envelope stored in McpfsAccount SQLite.
 */
export async function decryptHeaders(params: {
  envelopeJson: string;
  accountId: string;
  serverName: string;
  masterKeyMaterial: string;
}): Promise<Record<string, string>> {
  const decoded = await decryptJsonEnvelope({
    envelopeJson: params.envelopeJson,
    purpose: "headers",
    accountId: params.accountId,
    serverName: params.serverName,
    masterKeyMaterial: params.masterKeyMaterial,
  });
  if (!isRecord(decoded)) {
    throw new HttpError(500, "Decrypted server headers are not an object");
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(decoded)) {
    if (typeof v === "string") {
      result[k] = v;
    }
  }
  return result;
}

/**
 * Seal a short-lived OAuth state payload with AES-256-GCM derived from the
 * master key, encoded as URL-safe base64 `<iv>.<ciphertext>`.
 */
export async function sealOAuthState(
  payload: Record<string, unknown>,
  masterKeyMaterial: string,
): Promise<string> {
  const key = await deriveKek(masterKeyMaterial, "oauth-state");
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const aad = toArrayBufferView(encoder.encode("mcpfs:oauth-state:v1"));
  const plaintext = toArrayBufferView(encoder.encode(JSON.stringify(payload)));
  const ctBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    key,
    plaintext,
  );
  return `${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ctBuf))}`;
}

export async function unsealOAuthState(
  sealed: string,
  masterKeyMaterial: string,
): Promise<Record<string, unknown> | null> {
  if (!sealed || sealed.length > 4096) return null;
  const parts = sealed.split(".");
  if (parts.length !== 2) return null;
  const [ivPart, ctPart] = parts;
  if (!ivPart || !ctPart || !BASE64URL_RE.test(ivPart) || !BASE64URL_RE.test(ctPart)) {
    return null;
  }
  try {
    const key = await deriveKek(masterKeyMaterial, "oauth-state");
    const iv = base64UrlDecode(ivPart);
    if (iv.byteLength !== 12) return null;
    const ct = base64UrlDecode(ctPart);
    const aad = toArrayBufferView(encoder.encode("mcpfs:oauth-state:v1"));
    const ptBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key,
      ct,
    );
    const decoded: unknown = JSON.parse(decoder.decode(new Uint8Array(ptBuf)));
    return isRecord(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Varlock-style secret pattern collector.
 *
 * Enforces Varlock's >= 12 char minimum rule to prevent collision-driven
 * false-positive redactions of short common strings, while expanding each
 * stored secret with auth-scheme inner tokens, URL-encoded, base64, and
 * base64url encodings. Sorted longest-first for greedy replacement.
 */
export function collectRedactionPatterns(
  headerMaps: readonly (Record<string, string> | undefined)[],
  extraSecrets: readonly (string | null | undefined)[] = [],
): string[] {
  const baseSecrets = new Set<string>();

  const addCandidate = (rawVal: string): void => {
    const trimmed = rawVal.trim();
    if (trimmed.length >= MIN_REDACT_SECRET_LENGTH) {
      baseSecrets.add(trimmed);
    }
    const schemeMatch = AUTH_SCHEME_RE.exec(trimmed);
    const inner = schemeMatch?.[1]?.trim();
    if (inner && inner.length >= MIN_REDACT_SECRET_LENGTH) {
      baseSecrets.add(inner);
    }
  };

  for (const map of headerMaps) {
    if (!map) continue;
    for (const rawVal of Object.values(map)) {
      addCandidate(rawVal);
    }
  }
  for (const extra of extraSecrets) {
    if (typeof extra === "string" && extra.length > 0) {
      addCandidate(extra);
    }
  }

  const patterns = new Set<string>();
  for (const secret of baseSecrets) {
    patterns.add(secret);

    const urlEncoded = encodeURIComponent(secret);
    if (urlEncoded.length >= MIN_REDACT_SECRET_LENGTH) {
      patterns.add(urlEncoded);
    }

    const utf8Bytes = encoder.encode(secret);
    const b64 = base64Encode(utf8Bytes);
    if (b64.length >= MIN_REDACT_SECRET_LENGTH) {
      patterns.add(b64);
      const b64NoPad = b64.replace(/=+$/, "");
      if (b64NoPad.length >= MIN_REDACT_SECRET_LENGTH) {
        patterns.add(b64NoPad);
      }
    }

    const b64Url = base64UrlEncode(utf8Bytes);
    if (b64Url.length >= MIN_REDACT_SECRET_LENGTH) {
      patterns.add(b64Url);
    }
  }

  return [...patterns].sort((a, b) => b.length - a.length);
}

export function redactString(input: string, patterns: readonly string[]): string {
  if (!input || patterns.length === 0) return input;
  let out = input;
  for (const pattern of patterns) {
    if (out.includes(pattern)) {
      out = out.split(pattern).join(REDACTION_PLACEHOLDER);
    }
  }
  return out;
}

export function redactUnknown(
  value: unknown,
  patterns: readonly string[],
  seen = new WeakSet<object>(),
): unknown {
  if (patterns.length === 0) return value;
  if (typeof value === "string") {
    return redactString(value, patterns);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, patterns, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[redactString(k, patterns)] = redactUnknown(v, patterns, seen);
  }
  return out;
}

export function redactToolCallResult(
  result: McpToolCallResult,
  patterns: readonly string[],
): McpToolCallResult {
  if (patterns.length === 0) return result;
  const content: McpContentBlock[] = result.content.map((block): McpContentBlock => {
    const redacted = redactUnknown(block, patterns);
    if (isRecord(redacted) && typeof redacted.type === "string") {
      return {
        ...redacted,
        type: redacted.type,
        ...(typeof redacted.text === "string" ? { text: redacted.text } : {}),
        ...(typeof redacted.data === "string" ? { data: redacted.data } : {}),
        ...(typeof redacted.mimeType === "string" ? { mimeType: redacted.mimeType } : {}),
      };
    }
    return { type: block.type };
  });
  return {
    content,
    ...("structuredContent" in result
      ? { structuredContent: redactUnknown(result.structuredContent, patterns) }
      : {}),
    ...(result.isError === true ? { isError: true } : {}),
  };
}

export function redactUpstreamResourceResult(
  result: UpstreamResourceResult,
  patterns: readonly string[],
): UpstreamResourceResult {
  if (patterns.length === 0) return result;
  if ("contents" in result) {
    const contents: McpResourceContent[] = result.contents.map((item) => ({
      uri: redactString(item.uri, patterns),
      ...(item.mimeType !== undefined ? { mimeType: redactString(item.mimeType, patterns) } : {}),
      ...(item.text !== undefined ? { text: redactString(item.text, patterns) } : {}),
      ...(item.blob !== undefined ? { blob: redactString(item.blob, patterns) } : {}),
    }));
    return { contents };
  }
  if ("resources" in result) {
    const resources: McpResource[] = result.resources.map((r) => ({
      uri: redactString(r.uri, patterns),
      name: redactString(r.name, patterns),
      ...(r.description !== undefined ? { description: redactString(r.description, patterns) } : {}),
      ...(r.mimeType !== undefined ? { mimeType: redactString(r.mimeType, patterns) } : {}),
      ...(r.size !== undefined ? { size: r.size } : {}),
    }));
    return { resources };
  }
  const resourceTemplates: McpResourceTemplate[] = result.resourceTemplates.map((t) => ({
    uriTemplate: redactString(t.uriTemplate, patterns),
    name: redactString(t.name, patterns),
    ...(t.description !== undefined ? { description: redactString(t.description, patterns) } : {}),
    ...(t.mimeType !== undefined ? { mimeType: redactString(t.mimeType, patterns) } : {}),
  }));
  return { resourceTemplates };
}

export function redactError(err: unknown, patterns: readonly string[]): Error {
  if (err instanceof HttpError) {
    return new HttpError(
      err.status,
      redactString(err.message, patterns),
      err.details !== undefined ? redactUnknown(err.details, patterns) : undefined,
    );
  }
  if (err instanceof McpRpcError) {
    return new McpRpcError(
      err.code,
      redactString(err.message, patterns),
      err.data !== undefined ? redactUnknown(err.data, patterns) : undefined,
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new Error(redactString(msg, patterns));
}

/**
 * Pre-commit / projection invariant check: verify zero stored secret patterns
 * appear in any projected file before committing and pushing to Artifacts.
 */
export function assertNoSecretsInProjectedFiles(
  files: readonly ProjectedFile[],
  patterns: readonly string[],
): void {
  if (patterns.length === 0) return;
  for (const file of files) {
    const text = lenientDecoder.decode(file.content);
    for (const pattern of patterns) {
      if (text.includes(pattern)) {
        throw new HttpError(
          500,
          `Projection invariant violation: sensitive credential detected in projected file "${file.path}"`,
        );
      }
    }
  }
}
