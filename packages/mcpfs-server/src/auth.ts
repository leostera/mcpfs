import { isLoopbackHostname, base64UrlDecode } from "./secrets.js";
import {
  HttpError,
  isRecord,
  parseValidName,
  parseWorkspaceName,
  type PublicSessionInfo,
  type SessionKind,
  type SkillSummary,
  type UpdateSessionScopeInput,
} from "./types.js";

export interface ControlPlaneAuthEnv {
  readonly CF_ACCESS_TEAM_DOMAIN?: string;
  readonly CF_ACCESS_AUD?: string;
  readonly MCPFS_ADMIN_TOKEN?: string;
  readonly MCPFS_ENABLE_FIXTURE?: string;
  readonly MCPFS_MASTER_KEY?: string;
  readonly MCPFS_EMAIL_FROM?: string;
  readonly MCPFS_PUBLIC_DOMAIN?: string;
}

export interface ControlPlaneIdentity {
  readonly authMode: "cloudflare-access" | "bearer" | "local-dev";
  readonly user: string;
  readonly email?: string;
}

export function hasCloudflareAccessConfig(env: ControlPlaneAuthEnv): boolean {
  return Boolean(normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN) && parseAllowedAuds(env.CF_ACCESS_AUD).length > 0);
}

/**
 * If Cloudflare Access is configured and the request carries `Cf-Access-Jwt-Assertion`,
 * cryptographically verify the JWT and return the verified identity.
 * Returns `null` if Access is not configured or no assertion header is present.
 * Throws `401` if an assertion header is present but invalid or expired.
 */
export async function tryAuthenticateCloudflareAccess(
  request: Request,
  env: ControlPlaneAuthEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<ControlPlaneIdentity | null> {
  const teamDomain = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN);
  const allowedAuds = parseAllowedAuds(env.CF_ACCESS_AUD);
  if (!teamDomain || allowedAuds.length === 0) {
    return null;
  }
  const assertion = request.headers.get("Cf-Access-Jwt-Assertion")?.trim();
  if (!assertion) {
    return null;
  }
  const claims = await verifyAccessJwt(assertion, teamDomain, allowedAuds, fetchImpl);
  return {
    authMode: "cloudflare-access",
    user: claims.user,
    ...(claims.email ? { email: claims.email } : {}),
  };
}

interface JwksCacheEntry {
  readonly keys: readonly JsonWebKey[];
  readonly fetchedAt: number;
}

const JWKS_CACHE_TTL_MS = 5 * 60_000;
const CLOCK_SKEW_SECONDS = 60;
const jwksCache = new Map<string, JwksCacheEntry>();

export function isLoopbackHost(hostname: string): boolean {
  return isLoopbackHostname(hostname);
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
 * Authenticate a control-plane request.
 *
 * Security invariants:
 * - Never trusts unverified Cloudflare Access email headers.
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
      return {
        authMode: "cloudflare-access",
        user: claims.user,
        ...(claims.email ? { email: claims.email } : {}),
      };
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
): Promise<{ user: string; email?: string }> {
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

  const email =
    typeof payload.email === "string" && payload.email.trim().length > 0
      ? payload.email.trim().toLowerCase()
      : undefined;
  const user =
    email ??
    (typeof payload.sub === "string" && payload.sub
      ? payload.sub
      : "cloudflare-access-user");
  return { user, ...(email ? { email } : {}) };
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

  const sigCopy = new Uint8Array(signature.byteLength);
  sigCopy.set(signature);
  const inputCopy = new Uint8Array(signingInput.byteLength);
  inputCopy.set(signingInput);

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
        return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, sigCopy, inputCopy);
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

const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function parseSkillScopeName(raw: string): string {
  const trimmed = raw.trim();
  if (!SKILL_NAME_RE.test(trimmed)) {
    throw new HttpError(
      400,
      `Invalid skill name "${raw}": must start with a letter or digit and use only letters, digits, '.', '_' or '-'`,
      undefined,
      "invalid_skill_name",
    );
  }
  return trimmed;
}

export function parseScopeListInput(
  raw: unknown,
  fieldName: string,
  kind: "server" | "skill" | "workspace",
): readonly string[] | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!Array.isArray(raw)) {
    throw new HttpError(400, `Field '${fieldName}' must be an array of names or null`);
  }
  if (raw.length > 200) {
    throw new HttpError(400, `Field '${fieldName}' exceeds maximum of 200 entries`);
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw new HttpError(400, `Field '${fieldName}' must contain non-empty strings`);
    }
    const parsed =
      kind === "server"
        ? parseValidName(item.trim(), "server name")
        : kind === "workspace"
          ? parseWorkspaceName(item.trim())
          : parseSkillScopeName(item.trim());
    if (!seen.has(parsed)) {
      seen.add(parsed);
      normalized.push(parsed);
    }
  }
  return normalized;
}

export function parseUpdateSessionScopeInput(raw: unknown): UpdateSessionScopeInput {
  if (!isRecord(raw)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  const allowedServers = parseScopeListInput(raw.allowedServers, "allowedServers", "server");
  const allowedSkills = parseScopeListInput(raw.allowedSkills, "allowedSkills", "skill");
  const allowedWorkspaces = parseScopeListInput(
    raw.allowedWorkspaces,
    "allowedWorkspaces",
    "workspace",
  );
  if (
    allowedServers === undefined &&
    allowedSkills === undefined &&
    allowedWorkspaces === undefined
  ) {
    throw new HttpError(
      400,
      "Provide at least one of 'allowedServers', 'allowedSkills', or 'allowedWorkspaces'",
    );
  }
  return {
    ...(allowedServers !== undefined ? { allowedServers } : {}),
    ...(allowedSkills !== undefined ? { allowedSkills } : {}),
    ...(allowedWorkspaces !== undefined ? { allowedWorkspaces } : {}),
  };
}

export function parseStoredScopeList(
  raw: string | null | undefined,
): readonly string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    return parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
  } catch {
    return undefined;
  }
}

export function extractSkillNameFromPath(relPath: string): string | null {
  const cleaned = relPath.replace(/^\/+/, "");
  if (!cleaned) return null;
  const slashIdx = cleaned.indexOf("/");
  if (slashIdx <= 0) return null;
  return cleaned.slice(0, slashIdx);
}

export function isSkillAllowed(
  allowedSkills: readonly string[] | undefined,
  skillName: string,
): boolean {
  if (allowedSkills === undefined) return true;
  return allowedSkills.includes(skillName);
}

export function isSkillPathAllowed(
  allowedSkills: readonly string[] | undefined,
  relPath: string,
): boolean {
  if (allowedSkills === undefined) return true;
  const skillName = extractSkillNameFromPath(relPath);
  if (!skillName) return false;
  return allowedSkills.includes(skillName);
}

export function filterVisibleSkills(
  skills: readonly SkillSummary[],
  allowedSkills: readonly string[] | undefined,
): SkillSummary[] {
  if (allowedSkills === undefined) return [...skills];
  // Frontmatter names are author-controlled labels, not authorization identities.
  return skills
    .filter(
      (skill) =>
        isSkillPathAllowed(allowedSkills, skill.entryPath) &&
        isSkillPathAllowed(allowedSkills, `${skill.dir}/SKILL.md`),
    )
    .map((skill) => ({
      ...skill,
      files: skill.files.filter((file) => isSkillPathAllowed(allowedSkills, file.path)),
    }));
}

export function isWorkspaceAllowed(
  allowedWorkspaces: readonly string[] | undefined,
  workspaceName: string,
): boolean {
  if (allowedWorkspaces === undefined) return true;
  return allowedWorkspaces.includes(workspaceName);
}

export function isSessionScoped(auth: {
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
}): boolean {
  return (
    auth.allowedServers !== undefined ||
    auth.allowedSkills !== undefined ||
    auth.allowedWorkspaces !== undefined
  );
}

interface SessionScopeRow {
  device_id: string;
  device_name: string;
  kind: string | null;
  created_at: string;
  last_active_at: string | null;
  expires_at_ms: number;
  allowed_servers_json: string | null;
  allowed_skills_json: string | null;
  allowed_workspaces_json: string | null;
  client_ip: string | null;
  location: string | null;
  user_agent: string | null;
  [key: string]: SqlStorageValue;
}

export function formatPublicSessionRow(row: SessionScopeRow): PublicSessionInfo {
  const allowedServers = parseStoredScopeList(row.allowed_servers_json);
  const allowedSkills = parseStoredScopeList(row.allowed_skills_json);
  const allowedWorkspaces = parseStoredScopeList(row.allowed_workspaces_json);
  const kind: SessionKind =
    row.kind === "web"
      ? "web"
      : row.kind === "oauth"
        ? "oauth"
        : row.kind === "agent"
          ? "agent"
          : "cli";
  return {
    deviceId: row.device_id,
    deviceName: row.device_name,
    kind,
    createdAt: row.created_at,
    ...(row.last_active_at ? { lastSeenAt: row.last_active_at } : {}),
    expiresAt: new Date(row.expires_at_ms).toISOString(),
    ...(allowedServers !== undefined ? { allowedServers } : {}),
    ...(allowedSkills !== undefined ? { allowedSkills } : {}),
    ...(allowedWorkspaces !== undefined ? { allowedWorkspaces } : {}),
    ...(row.client_ip ? { ip: row.client_ip } : {}),
    ...(row.location ? { location: row.location } : {}),
    ...(row.user_agent ? { userAgent: row.user_agent } : {}),
  };
}

export function updateDeviceSessionScopeInSql(
  sql: SqlStorage,
  deviceId: string,
  input: UpdateSessionScopeInput,
  nowMs: number,
): PublicSessionInfo | null {
  const existing = sql
    .exec<SessionScopeRow>(
      `SELECT device_id, device_name, kind, created_at, last_active_at, expires_at_ms,
              allowed_servers_json, allowed_skills_json, allowed_workspaces_json,
              client_ip, location, user_agent
       FROM device_sessions
       WHERE device_id = ? AND expires_at_ms > ?`,
      deviceId,
      nowMs,
    )
    .toArray()[0];
  if (!existing) return null;

  const nextServersJson =
    input.allowedServers === undefined
      ? existing.allowed_servers_json
      : input.allowedServers === null
        ? null
        : JSON.stringify(input.allowedServers);
  const nextSkillsJson =
    input.allowedSkills === undefined
      ? existing.allowed_skills_json
      : input.allowedSkills === null
        ? null
        : JSON.stringify(input.allowedSkills);
  const nextWorkspacesJson =
    input.allowedWorkspaces === undefined
      ? existing.allowed_workspaces_json
      : input.allowedWorkspaces === null
        ? null
        : JSON.stringify(input.allowedWorkspaces);

  sql.exec(
    `UPDATE device_sessions
     SET allowed_servers_json = ?,
         allowed_skills_json = ?,
         allowed_workspaces_json = ?
     WHERE device_id = ?`,
    nextServersJson,
    nextSkillsJson,
    nextWorkspacesJson,
    deviceId,
  );

  return formatPublicSessionRow({
    ...existing,
    allowed_servers_json: nextServersJson,
    allowed_skills_json: nextSkillsJson,
    allowed_workspaces_json: nextWorkspacesJson,
  });
}
