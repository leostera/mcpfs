import { z } from "zod";
import type { FetchLike } from "../mcp-client.js";
import { HttpError, isRecord } from "../types.js";
import {
  ConnectorError,
  ConnectorHostBlockedError,
  ConnectorUnauthorizedError,
  defineConnectorTool,
  type ConnectorAnswerError,
  type ConnectorApi,
  type ConnectorCustomToolDef,
  type ConnectorHttpMethod,
  type ConnectorRawResponse,
  type ConnectorRequestOptions,
  type ConnectorTool,
  type StoredConnectorConfig,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_CONNECTOR_REDIRECTS = 3;
const MAX_TEXT_CHARS = 500_000;
const MAX_BINARY_BYTES = 600_000;
const USER_AGENT = "mcpfs/1.0 (https://mcpfs.xyz)";

const FORBIDDEN_CALLER_HEADERS = new Set([
  "authorization",
  "cookie",
  "host",
  "content-length",
  "proxy-authorization",
  "x-forwarded-for",
  "x-real-ip",
]);

const BLOCKED_EXACT_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".arpa"];

const HEADER_VALUE_SCHEMA = z
  .string()
  .max(1024)
  .regex(/^[^\r\n\0]*$/, "Header value may not contain line breaks or NUL bytes");

/**
 * Detect loopback, RFC1918 private, link-local, cloud metadata, CGNAT, ULA,
 * IPv4-mapped IPv6, and obfuscated numeric IP hostnames to prevent SSRF.
 */
export function isPrivateOrMetadataHost(rawHostname: string): boolean {
  const unwrapped = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!unwrapped) return true;
  if (BLOCKED_EXACT_HOSTS.has(unwrapped)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => unwrapped.endsWith(suffix))) return true;

  if (unwrapped.includes(":")) {
    return isBlockedIpv6(unwrapped);
  }

  // Reject single-integer or hex/octal obfuscated IPv4 forms (e.g. 2130706433, 0x7f000001, 0177.0.0.1).
  if (/^(0x[0-9a-f]+|\d+)$/.test(unwrapped)) return true;
  const ipv4 = parseStrictIpv4OrObfuscated(unwrapped);
  if (ipv4 !== null) {
    return isBlockedIpv4(ipv4);
  }
  return false;
}

/**
 * Check whether a URL is strictly eligible to receive connector credentials:
 * - HTTPS only (never HTTP, file, javascript, etc.)
 * - No embedded username/password or non-default port
 * - Not a private/loopback/link-local/metadata IP or local hostname
 * - Hostname explicitly matches the connector's allowlist (exact or `*.domain.tld`)
 */
export function isAllowedConnectorUrl(hosts: readonly string[], url: URL): boolean {
  if (url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.port !== "" && url.port !== "443") return false;
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isPrivateOrMetadataHost(hostname)) return false;

  return hosts.some((allowed) => {
    const clean = allowed.trim().toLowerCase().replace(/\.$/, "");
    if (!clean || isPrivateOrMetadataHost(clean.replace(/^\*\./, ""))) return false;
    if (clean.startsWith("*.")) {
      const suffix = clean.slice(1); // ".example.com"
      return hostname.endsWith(suffix) && hostname.length > suffix.length;
    }
    return hostname === clean;
  });
}

/**
 * Assert that `url` is strictly within the connector's HTTPS host allowlist.
 * Throws `ConnectorHostBlockedError` on any violation.
 */
export function assertAllowedConnectorUrl(hosts: readonly string[], url: URL): void {
  if (!isAllowedConnectorUrl(hosts, url)) {
    throw new ConnectorHostBlockedError(
      `Refused request to "${url.origin}": credentials may only be sent over HTTPS to allowlisted hosts (${hosts.join(", ")})`,
    );
  }
}

/**
 * Validate a public HTTPS endpoint URL (apiOrigin, authorizeUrl, tokenUrl) at config time.
 * Rejects non-HTTPS, credentials in URL, non-default ports, and private/loopback/metadata IPs.
 */
export function validatePublicHttpsUrl(raw: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new HttpError(400, `Field '${label}' is not a valid URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new HttpError(400, `Field '${label}' must use https://`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new HttpError(400, `Field '${label}' must not contain embedded credentials`);
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new HttpError(400, `Field '${label}' must not specify a custom port`);
  }
  if (isPrivateOrMetadataHost(parsed.hostname)) {
    throw new HttpError(400, `Field '${label}' points to a private, loopback, or metadata address`);
  }
  return parsed;
}

/**
 * Validate a redirect `Location` target against the connector's host allowlist.
 * Cross-host, non-HTTPS, or private-IP redirects are strictly refused so credentials never leak.
 */
export function validateSafeRedirectTarget(
  currentUrl: URL,
  location: string | null,
  hosts: readonly string[],
): URL {
  if (!location || location.trim().length === 0) {
    throw new ConnectorError(502, "Upstream API redirect missing Location header");
  }
  let target: URL;
  try {
    target = new URL(location, currentUrl);
  } catch {
    throw new ConnectorError(502, "Upstream API redirect has malformed Location URL");
  }
  assertAllowedConnectorUrl(hosts, target);
  return target;
}

export interface CreateConnectorApiParams {
  readonly config: StoredConnectorConfig;
  readonly authHeaders: Readonly<Record<string, string>>;
  readonly fetchImpl?: FetchLike;
  readonly answerError?: (json: unknown) => ConnectorAnswerError | null;
  /** Named operations must not redirect into a different operation. */
  readonly fixedPreset?: boolean;
}

/**
 * Create a safe, credential-injecting HTTP API client for one connector call.
 * - Enforces HTTPS + strict host allowlisting before every request AND every redirect hop
 * - Always uses `redirect: "manual"`
 * - Strips caller-supplied `Authorization` / `Cookie` / configured auth headers
 * - Throws `ConnectorUnauthorizedError` on HTTP 401 (or template `answerError` unauthorized)
 */
export function createConnectorApi(params: CreateConnectorApiParams): ConnectorApi {
  const { config, authHeaders, answerError } = params;
  const fetchImpl: FetchLike = params.fetchImpl ?? ((input, init) => fetch(input, init));
  const blockedHeaderNames = new Set(FORBIDDEN_CALLER_HEADERS);
  for (const name of Object.keys(authHeaders)) {
    blockedHeaderNames.add(name.toLowerCase());
  }
  if (config.authHeaderName) {
    blockedHeaderNames.add(config.authHeaderName.toLowerCase());
  }

  async function sendWithSafeRedirects(
    method: string,
    currentUrl: URL,
    headers: Headers,
    body: string | Uint8Array | undefined,
    timeoutMs: number,
    hop = 0,
  ): Promise<Response> {
    assertAllowedConnectorUrl(config.hosts, currentUrl);
    const response = await fetchImpl(currentUrl.toString(), {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("Location");
      await response.body?.cancel().catch(() => {});
      if (params.fixedPreset) throw new ConnectorError(502, "Google API unexpectedly redirected the request");
      if (hop >= MAX_CONNECTOR_REDIRECTS) {
        throw new ConnectorError(502, "Upstream API exceeded maximum redirect hops");
      }
      const nextUrl = validateSafeRedirectTarget(currentUrl, location, config.hosts);
      if (response.status === 303) {
        headers.delete("Content-Type");
        return sendWithSafeRedirects("GET", nextUrl, headers, undefined, timeoutMs, hop + 1);
      }
      return sendWithSafeRedirects(method, nextUrl, headers, body, timeoutMs, hop + 1);
    }

    return response;
  }

  async function executeRequest(
    method: ConnectorHttpMethod,
    path: string,
    options: ConnectorRequestOptions = {},
  ): Promise<Response> {
    let url: URL;
    try {
      url = new URL(path, config.apiOrigin);
    } catch {
      throw new ConnectorError(400, `Invalid API path: ${path.slice(0, 120)}`);
    }
    assertAllowedConnectorUrl(config.hosts, url);

    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value === undefined) continue;
        if (typeof value === "string") {
          url.searchParams.append(key, value);
        } else {
          for (const item of value) url.searchParams.append(key, item);
        }
      }
    }

    const bodyPayload =
      options.raw ??
      (options.body !== undefined
        ? { contentType: "application/json", data: JSON.stringify(options.body) }
        : undefined);

    const headers = new Headers({
      "User-Agent": USER_AGENT,
      Accept: options.accept ?? "application/json",
    });

    if (config.defaultHeaders) {
      for (const [k, v] of Object.entries(config.defaultHeaders)) {
        if (!blockedHeaderNames.has(k.toLowerCase())) {
          headers.set(k, v);
        }
      }
    }
    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        if (!blockedHeaderNames.has(k.toLowerCase())) {
          headers.set(k, v);
        }
      }
    }
    if (bodyPayload) {
      headers.set("Content-Type", bodyPayload.contentType);
    }
    // Always apply credentials LAST so no caller or default header can override them.
    for (const [k, v] of Object.entries(authHeaders)) {
      headers.set(k, v);
    }

    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1000), MAX_TIMEOUT_MS);
    const response = await sendWithSafeRedirects(method, url, headers, bodyPayload?.data, timeoutMs);

    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      throw new ConnectorUnauthorizedError();
    }

    if (!response.ok) {
      if (params.fixedPreset) {
        throw new ConnectorError(response.status, await googleApiErrorMessage(response));
      }
      const errText = await response.text().catch(() => "");
      const detail = extractApiErrorMessage(errText) ?? `HTTP ${response.status}`;
      throw new ConnectorError(response.status, `${config.title ?? "Connector"}: ${detail}`);
    }

    return response;
  }

  return {
    async request(method, path, options) {
      const response = await executeRequest(method, path, options);
      const text = await response.text();
      if (!text) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return text;
      }
      if (answerError) {
        const err = answerError(parsed);
        if (err) {
          if (err.unauthorized) throw new ConnectorUnauthorizedError();
          throw new ConnectorError(err.status, `${config.title ?? "Connector"}: ${err.message}`);
        }
      }
      return parsed;
    },

    async requestRaw(method, path, options): Promise<ConnectorRawResponse> {
      const response = await executeRequest(method, path, options);
      const contentType = response.headers.get("Content-Type") ?? "";
      const body = await response.arrayBuffer();
      if (answerError && /[/+]json\b/i.test(contentType) && body.byteLength > 0) {
        try {
          const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
          const err = answerError(parsed);
          if (err) {
            if (err.unauthorized) throw new ConnectorUnauthorizedError();
            throw new ConnectorError(err.status, `${config.title ?? "Connector"}: ${err.message}`);
          }
        } catch (err) {
          if (err instanceof ConnectorUnauthorizedError || err instanceof ConnectorError) throw err;
        }
      }
      return { status: response.status, contentType, body };
    },
  };
}

/**
 * Automatic safe `request` escape-hatch tool exposed on customizable REST API connectors.
 * Never allows caller-supplied `Authorization` or credential headers.
 */
export function createRequestTool(
  config: Pick<StoredConnectorConfig, "title" | "apiOrigin" | "hosts" | "authHeaderName">,
  reference?: string,
): ConnectorTool {
  const title = config.title ?? new URL(config.apiOrigin).hostname;
  const hostsList = config.hosts.join(", ");
  const forbidden = new Set(FORBIDDEN_CALLER_HEADERS);
  if (config.authHeaderName) {
    forbidden.add(config.authHeaderName.toLowerCase());
  }

  const schema = z
    .object({
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).describe("HTTP method."),
      path: z
        .string()
        .min(1)
        .max(4096)
        .describe(`Relative API path (e.g. "/v1/...") or full HTTPS URL on ${hostsList}.`),
      query: z
        .record(
          z.string().max(128),
          z.union([z.string().max(8192), z.array(z.string().max(8192)).max(100)]),
        )
        .optional()
        .describe("Query parameters; arrays repeat the parameter."),
      body: z.unknown().optional().describe("JSON request body."),
      text: z
        .object({
          contentType: z.string().max(256).regex(/^[^\r\n\0]*$/),
          data: z.string().max(5_000_000),
        })
        .strict()
        .optional()
        .describe("Non-JSON body sent verbatim instead of `body`."),
      headers: z
        .record(z.string(), HEADER_VALUE_SCHEMA)
        .superRefine((hdrs, ctx) => {
          for (const name of Object.keys(hdrs)) {
            if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) {
              ctx.addIssue({ code: "custom", message: `"${name.slice(0, 64)}" is not a valid header name`, path: [name] });
            } else if (forbidden.has(name.toLowerCase())) {
              ctx.addIssue({ code: "custom", message: `Header "${name}" is managed by mcpfs and cannot be overridden`, path: [name] });
            }
          }
        })
        .optional()
        .describe("Optional extra headers (Authorization and credential headers are forbidden)."),
    })
    .strict();

  return defineConnectorTool({
    name: "request",
    description:
      `Calls any endpoint of the ${title} API${reference ? ` (${reference})` : ""}. ` +
      `\`path\` is relative to ${config.apiOrigin} or an HTTPS URL on ${hostsList}. ` +
      "Returns { status, contentType, json | text | base64, truncated }. Credentials are injected automatically.",
    schema,
    idempotent: false,
    async run(api, input) {
      if (input.body !== undefined && input.text !== undefined) {
        throw new ConnectorError(400, "Pass either `body` or `text`, not both");
      }
      const raw = await api.requestRaw(input.method, input.path, {
        ...(input.query ? { query: input.query } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.text ? { raw: input.text } : {}),
        ...(input.headers ? { headers: input.headers } : {}),
        accept: "*/*",
      });
      return formatRawConnectorResponse(raw);
    },
  });
}

/**
 * Compile a user-defined declarative REST tool (`ConnectorCustomToolDef`) into a typed Zod `ConnectorTool`.
 * Extracts `{param}` placeholders from `def.path` as required string parameters.
 */
export function createCustomDeclarativeTool(def: ConnectorCustomToolDef): ConnectorTool {
  const pathParams: string[] = [];
  for (const m of def.path.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    if (m[1]) pathParams.push(m[1]);
  }
  const shape: Record<string, z.ZodType> = {};
  for (const p of pathParams) {
    shape[p] = z.string().min(1).max(256).describe(`Path parameter {${p}}`);
  }
  for (const q of def.queryParams ?? []) {
    if (!shape[q]) {
      shape[q] = z.string().max(1024).optional().describe(`Query parameter ${q}`);
    }
  }
  if (def.hasBody || def.method === "POST" || def.method === "PUT" || def.method === "PATCH") {
    shape.body = z.unknown().optional().describe("JSON request body");
  }

  return defineConnectorTool({
    name: def.name,
    description: def.description,
    schema: z.object(shape).strict(),
    idempotent: def.method === "GET",
    async run(api, input) {
      let resolvedPath = def.path;
      for (const p of pathParams) {
        const val = String(input[p] ?? "");
        resolvedPath = resolvedPath.replaceAll(`{${p}}`, encodeURIComponent(val));
      }
      const query: Record<string, string | undefined> = {};
      for (const q of def.queryParams ?? []) {
        const val = input[q];
        if (typeof val === "string") query[q] = val;
      }
      return api.request(def.method, resolvedPath, {
        ...(Object.keys(query).length > 0 ? { query } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
      });
    },
  });
}

function formatRawConnectorResponse(raw: ConnectorRawResponse): Record<string, unknown> {
  const bytes = new Uint8Array(raw.body);
  const base = { status: raw.status, contentType: raw.contentType };
  if (bytes.length === 0) {
    return { ...base, json: null, truncated: false };
  }
  if (/[/+]json\b/i.test(raw.contentType)) {
    const text = new TextDecoder().decode(bytes);
    if (text.length <= MAX_TEXT_CHARS) {
      try {
        const parsedJson: unknown = JSON.parse(text);
        return { ...base, json: parsedJson, truncated: false };
      } catch {
        // Fall through to text representation.
      }
    }
    return { ...base, text: text.slice(0, MAX_TEXT_CHARS), truncated: text.length > MAX_TEXT_CHARS };
  }
  if (/^text\/|xml|javascript|csv|x-www-form-urlencoded/i.test(raw.contentType)) {
    const text = new TextDecoder().decode(bytes);
    return { ...base, text: text.slice(0, MAX_TEXT_CHARS), truncated: text.length > MAX_TEXT_CHARS };
  }
  return {
    ...base,
    base64: bytesToBase64(bytes.subarray(0, MAX_BINARY_BYTES)),
    bytes: bytes.length,
    truncated: bytes.length > MAX_BINARY_BYTES,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// Never echo provider error text: it may quote a private query, document, or payload.
async function googleApiErrorMessage(response: Response): Promise<string> {
  const quotaMessage = `Google API quota or rate limit reached (HTTP ${response.status}). Check quota before retrying.`;
  if (response.status === 403) {
    const json: unknown = await response.json().catch(() => null);
    const error = isRecord(json) && isRecord(json.error) ? json.error : null;
    const details = [...(Array.isArray(error?.errors) ? error.errors : []), ...(Array.isArray(error?.details) ? error.details : [])];
    const reasons = details.filter(isRecord).map((detail) => detail.reason);
    if (reasons.some((r) => r === "quotaExceeded" || r === "dailyLimitExceeded" || r === "rateLimitExceeded" || r === "userRateLimitExceeded" || r === "RATE_LIMIT_EXCEEDED")) return quotaMessage;
    if (reasons.includes("SERVICE_DISABLED") || reasons.includes("accessNotConfigured")) {
      return "Google API not enabled for this OAuth client project (HTTP 403). Enable the service before retrying.";
    }
    return "Google API denied access (HTTP 403). Check granted scope, resource sharing, and Workspace policy.";
  }
  await response.body?.cancel().catch(() => {});
  return response.status === 429 ? quotaMessage : `Google API request failed (HTTP ${response.status}).`;
}

function extractApiErrorMessage(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.slice(0, 300);
      if (typeof parsed.error_description === "string" && parsed.error_description.trim()) {
        return parsed.error_description.slice(0, 300);
      }
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.slice(0, 300);
      if (isRecord(parsed.error) && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
        return parsed.error.message.slice(0, 300);
      }
    }
  } catch {
    // Non-JSON error body.
  }
  return trimmed.slice(0, 300);
}

function parseStrictIpv4OrObfuscated(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length < 2 || parts.length > 4) return null;
  // If all labels look numeric (decimal, octal, or hex), treat as IPv4 (and block obfuscated forms).
  if (!parts.every((p) => /^(0x[0-9a-f]+|\d+)$/.test(p))) return null;
  if (parts.length !== 4) {
    // Shorthand IPv4 like 127.1 -> conservatively block.
    return [127, 0, 0, 1];
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (part.startsWith("0x") || (part.length > 1 && part.startsWith("0"))) {
      // Hex or octal octet -> conservatively block.
      return [127, 0, 0, 1];
    }
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  const [a, b, c, d] = octets;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

function isBlockedIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isBlockedIpv6(raw: string): boolean {
  const host = raw.split("%")[0] ?? raw;
  if (host === "::" || host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "0:0:0:0:0:0:0:0") {
    return true;
  }
  // Check IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  const v4MappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (v4MappedDotted?.[1]) {
    const parsed = parseStrictIpv4OrObfuscated(v4MappedDotted[1]);
    return parsed ? isBlockedIpv4(parsed) : true;
  }
  if (host.startsWith("::ffff:") || host.startsWith("0:0:0:0:0:ffff:")) {
    return true;
  }
  const firstGroup = host.split(":")[0] ?? "";
  const firstVal = Number.parseInt(firstGroup || "0", 16);
  if (!Number.isFinite(firstVal)) return true;
  // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
  if ((firstVal & 0xfe00) === 0xfc00) return true;
  if ((firstVal & 0xffc0) === 0xfe80) return true;
  if ((firstVal & 0xff00) === 0xff00) return true;
  return false;
}
