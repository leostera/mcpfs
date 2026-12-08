import { HttpError, isRecord } from "./types";

export interface ControlPlaneAuthEnv {
  readonly CF_ACCESS_TEAM_DOMAIN?: string;
  readonly CF_ACCESS_AUD?: string;
  readonly MCPFS_ADMIN_TOKEN?: string;
  readonly MCPFS_ENABLE_FIXTURE?: string;
}

export interface ControlPlaneIdentity {
  readonly authMode: "cloudflare-access" | "bearer" | "local-dev";
  readonly user: string;
}

interface JwksCacheEntry {
  readonly keys: readonly JsonWebKey[];
  readonly fetchedAt: number;
}

const JWKS_CACHE_TTL_MS = 5 * 60_000;
const CLOCK_SKEW_SECONDS = 60;
const jwksCache = new Map<string, JwksCacheEntry>();

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

export function isFixtureEnabled(url: URL, env: ControlPlaneAuthEnv): boolean {
  return isLoopbackHost(url.hostname) || env.MCPFS_ENABLE_FIXTURE === "true";
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const tok = match?.[1];
  return tok ? tok.trim() : null;
}

/**
 * Authenticate a control-plane `/api/*` request.
 *
 * Security invariants:
 * - Never trusts unverified `Cf-Access-Authenticated-User-Email` headers.
 * - Verifies `Cf-Access-Jwt-Assertion` cryptographically against team JWKS.
 * - Fails closed on non-loopback deployments when no auth env vars are set.
 */
export async function authenticateControlPlane(
  request: Request,
  env: ControlPlaneAuthEnv,
  url: URL,
  fetchImpl: typeof fetch = fetch,
): Promise<ControlPlaneIdentity> {
  const teamDomain = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN);
  const allowedAuds = parseAllowedAuds(env.CF_ACCESS_AUD);
  const adminToken = env.MCPFS_ADMIN_TOKEN?.trim() ?? "";

  const hasAccessConfig = Boolean(teamDomain && allowedAuds.length > 0);
  const hasAdminToken = adminToken.length > 0;

  if (hasAccessConfig) {
    const assertion = request.headers.get("Cf-Access-Jwt-Assertion")?.trim();
    if (assertion) {
      const claims = await verifyAccessJwt(assertion, teamDomain, allowedAuds, fetchImpl);
      return { authMode: "cloudflare-access", user: claims.user };
    }
  }

  if (hasAdminToken) {
    const bearer = extractBearerToken(request);
    if (bearer && (await timingSafeEqualStrings(bearer, adminToken))) {
      return { authMode: "bearer", user: "admin-token" };
    }
  }

  if (hasAccessConfig || hasAdminToken) {
    throw new HttpError(401, "Control plane authentication required");
  }

  if (isLoopbackHost(url.hostname)) {
    return { authMode: "local-dev", user: "local-dev" };
  }

  throw new HttpError(
    503,
    "Control plane authentication is not configured (configure CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD or MCPFS_ADMIN_TOKEN)",
  );
}

export function clearJwksCache(): void {
  jwksCache.clear();
}

function normalizeTeamDomain(raw: string | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function parseAllowedAuds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function verifyAccessJwt(
  token: string,
  teamDomain: string,
  allowedAuds: readonly string[],
  fetchImpl: typeof fetch,
): Promise<{ user: string }> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new HttpError(401, "Invalid Cloudflare Access JWT format");
  }
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) {
    throw new HttpError(401, "Invalid Cloudflare Access JWT segments");
  }

  const header = decodeJwtJson(headerB64, "header");
  const payload = decodeJwtJson(payloadB64, "payload");
  if (header.alg !== "RS256") {
    throw new HttpError(401, `Unsupported Access JWT algorithm: ${String(header.alg ?? "")}`);
  }

  validateJwtClaims(payload, teamDomain, allowedAuds);

  const kid = typeof header.kid === "string" ? header.kid : undefined;
  const sigBytes = base64UrlDecode(sigB64);
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);

  const verified = await verifyWithJwks(teamDomain, kid, signingInput, sigBytes, fetchImpl);
  if (!verified) {
    throw new HttpError(401, "Invalid Cloudflare Access JWT signature");
  }

  const user =
    typeof payload.email === "string" && payload.email
      ? payload.email
      : typeof payload.sub === "string" && payload.sub
        ? payload.sub
        : "cloudflare-access-user";
  return { user };
}

function validateJwtClaims(
  payload: Record<string, unknown>,
  teamDomain: string,
  allowedAuds: readonly string[],
): void {
  const expectedIss = `https://${teamDomain}`;
  if (payload.iss !== expectedIss) {
    throw new HttpError(401, "Cloudflare Access JWT issuer mismatch");
  }

  const audList =
    typeof payload.aud === "string"
      ? [payload.aud]
      : Array.isArray(payload.aud)
        ? payload.aud.filter((a): a is string => typeof a === "string")
        : [];
  if (!audList.some((aud) => allowedAuds.includes(aud))) {
    throw new HttpError(401, "Cloudflare Access JWT audience mismatch");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec - CLOCK_SKEW_SECONDS) {
    throw new HttpError(401, "Cloudflare Access JWT has expired");
  }
  if (typeof payload.nbf === "number" && payload.nbf > nowSec + CLOCK_SKEW_SECONDS) {
    throw new HttpError(401, "Cloudflare Access JWT is not yet valid");
  }
}

async function verifyWithJwks(
  teamDomain: string,
  kid: string | undefined,
  signingInput: Uint8Array,
  signature: Uint8Array,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  const keys = await fetchJwksKeys(teamDomain, false, fetchImpl);
  if (await tryVerifyWithKeys(keys, kid, signingInput, signature)) {
    return true;
  }
  // Key rotation fallback: force refresh JWKS once if kid wasn't matched.
  const freshKeys = await fetchJwksKeys(teamDomain, true, fetchImpl);
  return tryVerifyWithKeys(freshKeys, kid, signingInput, signature);
}

async function tryVerifyWithKeys(
  keys: readonly JsonWebKey[],
  kid: string | undefined,
  signingInput: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const candidates = kid
    ? keys.filter((k) => {
        const record: unknown = k;
        return isRecord(record) && record.kid === kid;
      })
    : keys;
  const toTry = candidates.length > 0 ? candidates : keys;

  const results = await Promise.all(
    toTry.map(async (jwk) => {
      try {
        const cryptoKey = await crypto.subtle.importKey(
          "jwk",
          jwk,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, signature, signingInput);
      } catch {
        return false;
      }
    }),
  );
  return results.some(Boolean);
}

async function fetchJwksKeys(
  teamDomain: string,
  forceRefresh: boolean,
  fetchImpl: typeof fetch,
): Promise<readonly JsonWebKey[]> {
  const certsUrl = `https://${teamDomain}/cdn-cgi/access/certs`;
  const cached = jwksCache.get(certsUrl);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    return cached.keys;
  }

  const res = await fetchImpl(certsUrl, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) {
    throw new HttpError(502, `Failed to fetch Cloudflare Access JWKS (HTTP ${res.status})`);
  }
  const body: unknown = await res.json();
  if (!isRecord(body) || !Array.isArray(body.keys)) {
    throw new HttpError(502, "Invalid Cloudflare Access JWKS response");
  }
  const keys = body.keys.filter((k): k is JsonWebKey => isRecord(k));
  jwksCache.set(certsUrl, { keys, fetchedAt: Date.now() });
  return keys;
}

function decodeJwtJson(segment: string, label: string): Record<string, unknown> {
  try {
    const text = new TextDecoder().decode(base64UrlDecode(segment));
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) {
      throw new Error("not an object");
    }
    return parsed;
  } catch {
    throw new HttpError(401, `Malformed Cloudflare Access JWT ${label}`);
  }
}

function base64UrlDecode(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}
