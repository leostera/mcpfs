import {
  collectRedactionPatterns,
  decryptJsonEnvelope,
  encryptJsonEnvelope,
  generateDeviceToken,
  redactString,
  sha256Hex,
} from "../secrets.js";
import {
  computeEarliestPruneTarget,
  computeNextPruneAlarmTime,
  DEFAULT_SESSION_TTL_SECONDS,
  type AsyncMutex,
} from "../sync-lock.js";
import {
  HttpError,
  isRecord,
  type AgentAction,
  type AgentActionResult,
  type AgentCreateInput,
  type AgentCreateResult,
  type AgentMcpConnection,
  type AgentProvider,
  type AgentRunInput,
  type AgentRunResult,
  type AgentStatus,
  type AgentUpdateInput,
  type AgentUpdateResult,
  type PublicAgentInfo,
} from "../types.js";
import { collectStoredAccountSecretPatterns, resolveMasterKeyForEnv } from "./oauth-flow.js";
import {
  providerCatalogLabel,
  readConnectedProviderIds,
  resolveDecryptedProviderCredential,
} from "./providers.js";
import {
  backfillCallLogForDeviceId,
  ensureAccountMetaRow,
  normalizeAllowedServers,
  queryEarliestSessionExpiry,
  type SqlExecLike,
} from "./store.js";
import { resolveAccountWebOrigin } from "./web-auth.js";

export interface AgentStorageLike {
  readonly sql: SqlExecLike;
  transactionSync<T>(fn: () => T): T;
}

const CLAUDE_API_HOST = "api.anthropic.com";
const OPENAI_API_HOST = "api.openai.com";
const OPENAI_CODEX_API_HOST = "chatgpt.com";
const AGENT_UPSTREAM_TIMEOUT_MS = 45_000;

function resolveClaudeApiUrl(env: unknown, path: "/v1/agents" | "/v1/messages"): string {
  const override =
    typeof env === "object" &&
    env !== null &&
    "ANTHROPIC_API_BASE" in env &&
    typeof env.ANTHROPIC_API_BASE === "string"
      ? env.ANTHROPIC_API_BASE.trim()
      : "";
  if (override) {
    return new URL(path, override).toString();
  }
  const url = new URL(`https://${CLAUDE_API_HOST}`);
  url.pathname = path;
  return url.toString();
}

function resolveOpenAiApiUrl(env: unknown, path: "/v1/responses"): string {
  const override =
    typeof env === "object" &&
    env !== null &&
    "OPENAI_API_BASE" in env &&
    typeof env.OPENAI_API_BASE === "string"
      ? env.OPENAI_API_BASE.trim()
      : "";
  if (override) {
    return new URL(path, override).toString();
  }
  const url = new URL(`https://${OPENAI_API_HOST}`);
  url.pathname = path;
  return url.toString();
}

function resolveOpenAiCodexApiUrl(env: unknown): string {
  const override =
    typeof env === "object" &&
    env !== null &&
    "OPENAI_CODEX_API_BASE" in env &&
    typeof env.OPENAI_CODEX_API_BASE === "string"
      ? env.OPENAI_CODEX_API_BASE.trim()
      : "";
  const defaultBase = new URL(`https://${OPENAI_CODEX_API_HOST}`);
  defaultBase.pathname = "/backend-api";
  const base = (override || defaultBase.toString()).replace(/\/+$/, "");
  if (base.endsWith("/codex/responses")) return base;
  if (base.endsWith("/codex")) return `${base}/responses`;
  return `${base}/codex/responses`;
}

interface AgentRow {
  [key: string]: SqlStorageValue;
  id: string;
  name: string;
  provider: string;
  model: string;
  system_prompt: string;
  endpoint_url: string | null;
  remote_agent_id: string | null;
  allowed_servers_json: string;
  skills_json: string;
  workspace: string | null;
  session_device_id: string | null;
  mcp_token_enc: string | null;
  provider_secret_enc: string | null;
  has_credentials: number;
  status: string;
  created_at: string;
  updated_at: string;
}

function parseProvider(raw: string): AgentProvider {
  if (raw === "cloudflare" || raw === "claude" || raw === "openai" || raw === "custom") return raw;
  return "custom";
}

function parseStatus(raw: string): AgentStatus {
  if (raw === "active" || raw === "paused" || raw === "revoked") return raw;
  return "paused";
}

function parseStringArrayJson(raw: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function resolveAccountMcpUrl(selfOrigin: string, userId: string): string {
  const parsed = new URL(selfOrigin);
  const webOrigin = resolveAccountWebOrigin(parsed.origin, parsed.hostname, userId);
  return `${webOrigin}/mcp`;
}

function rowToPublicAgent(
  row: AgentRow,
  mcpUrl: string,
  connectedProviders?: ReadonlySet<string>,
): PublicAgentInfo {
  const provider = parseProvider(row.provider);
  const hasAccountProvider = connectedProviders !== undefined && connectedProviders.has(provider);
  return {
    id: row.id,
    name: row.name,
    provider,
    model: row.model,
    systemPrompt: row.system_prompt,
    endpointUrl: row.endpoint_url,
    remoteAgentId: row.remote_agent_id,
    allowedServers: parseStringArrayJson(row.allowed_servers_json),
    skills: parseStringArrayJson(row.skills_json),
    workspace: row.workspace,
    sessionDeviceId: row.session_device_id,
    mcpUrl,
    status: parseStatus(row.status),
    hasCredentials: row.has_credentials === 1 || hasAccountProvider,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hasLiveDeviceSession(sql: SqlExecLike, deviceId: string, nowMs: number): boolean {
  const rows = sql
    .exec<{ [key: string]: SqlStorageValue; expires_at_ms: number }>(
      "SELECT expires_at_ms FROM device_sessions WHERE device_id = ? AND expires_at_ms > ?",
      deviceId,
      nowMs,
    )
    .toArray();
  return rows.length > 0;
}

function readAgentRow(sql: SqlExecLike, id: string): AgentRow | null {
  return (
    sql
      .exec<AgentRow>(
        `SELECT id, name, provider, model, system_prompt, endpoint_url, remote_agent_id,
                allowed_servers_json, skills_json, workspace, session_device_id,
                mcp_token_enc, provider_secret_enc, has_credentials, status, created_at, updated_at
         FROM agents
         WHERE id = ?`,
        id,
      )
      .toArray()[0] ?? null
  );
}

function listAgentRows(sql: SqlExecLike): AgentRow[] {
  return sql
    .exec<AgentRow>(
      `SELECT id, name, provider, model, system_prompt, endpoint_url, remote_agent_id,
              allowed_servers_json, skills_json, workspace, session_device_id,
              mcp_token_enc, provider_secret_enc, has_credentials, status, created_at, updated_at
       FROM agents
       ORDER BY created_at DESC`,
    )
    .toArray();
}

async function encryptAgentSecret(params: {
  secret: string;
  purpose: "agent-provider-secret" | "agent-mcp-token";
  userId: string;
  agentId: string;
  masterKey: string;
}): Promise<string> {
  return encryptJsonEnvelope({
    payload: { secret: params.secret },
    purpose: params.purpose,
    accountId: params.userId,
    serverName: `agent:${params.agentId}`,
    masterKeyMaterial: params.masterKey,
  });
}

async function decryptAgentSecret(params: {
  envelopeJson: string;
  purpose: "agent-provider-secret" | "agent-mcp-token";
  userId: string;
  agentId: string;
  masterKey: string;
}): Promise<string | null> {
  const raw = await decryptJsonEnvelope({
    envelopeJson: params.envelopeJson,
    purpose: params.purpose,
    accountId: params.userId,
    serverName: `agent:${params.agentId}`,
    masterKeyMaterial: params.masterKey,
  });
  if (isRecord(raw) && typeof raw.secret === "string" && raw.secret.length > 0) {
    return raw.secret;
  }
  return null;
}

function buildEffectiveSystemPrompt(row: AgentRow): string {
  const parts: string[] = [];
  if (row.system_prompt.trim()) {
    parts.push(row.system_prompt.trim());
  }
  const skills = parseStringArrayJson(row.skills_json);
  if (skills.length > 0) {
    parts.push(`Attached mcpfs skills: ${skills.join(", ")}.`);
  }
  if (row.workspace) {
    parts.push(`Attached mcpfs workspace: ${row.workspace} (/Users/Shared/mcpfs/workspaces/${row.workspace}).`);
  }
  return parts.join("\n\n");
}

function extractTextFromUpstreamBody(body: unknown, rawText: string): { output: string; remoteRunId?: string } {
  if (isRecord(body)) {
    const remoteRunId =
      typeof body.id === "string"
        ? body.id
        : typeof body.runId === "string"
          ? body.runId
          : typeof body.session_id === "string"
            ? body.session_id
            : undefined;
    if (typeof body.output_text === "string" && body.output_text.length > 0) {
      return { output: body.output_text, ...(remoteRunId ? { remoteRunId } : {}) };
    }
    if (Array.isArray(body.output)) {
      const texts: string[] = [];
      for (const item of body.output) {
        if (isRecord(item) && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (isRecord(part) && typeof part.text === "string") {
              texts.push(part.text);
            }
          }
        }
      }
      if (texts.length > 0) {
        return { output: texts.join("\n"), ...(remoteRunId ? { remoteRunId } : {}) };
      }
    }
    if (Array.isArray(body.content)) {
      const texts = body.content
        .filter((b): b is Record<string, unknown> => isRecord(b) && typeof b.text === "string")
        .map((b) => String(b.text));
      if (texts.length > 0) {
        return { output: texts.join("\n"), ...(remoteRunId ? { remoteRunId } : {}) };
      }
    }
    if (typeof body.output === "string") {
      return { output: body.output, ...(remoteRunId ? { remoteRunId } : {}) };
    }
    if (typeof body.response === "string") {
      return { output: body.response, ...(remoteRunId ? { remoteRunId } : {}) };
    }
    if (typeof body.message === "string") {
      return { output: body.message, ...(remoteRunId ? { remoteRunId } : {}) };
    }
    return {
      output: JSON.stringify(body, null, 2),
      ...(remoteRunId ? { remoteRunId } : {}),
    };
  }
  return { output: rawText };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AGENT_UPSTREAM_TIMEOUT_MS);
  try {
    return await fetchImpl(url, {
      ...init,
      redirect: "manual",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function registerRemoteAgentBestEffort(params: {
  env: unknown;
  provider: AgentProvider;
  endpointUrl: string | null;
  credential: string;
  name: string;
  model: string;
  systemPrompt: string;
  mcpUrl: string;
  scopedToken: string;
  skills: readonly string[];
  workspace: string | null;
  fetchImpl: typeof fetch;
}): Promise<{ id?: string; status: string }> {
  try {
    if (params.provider === "claude") {
      const targetUrl = params.endpointUrl ?? resolveClaudeApiUrl(params.env, "/v1/agents");
      const res = await fetchWithTimeout(
        targetUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": params.credential,
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "managed-agents-2026-04-01",
          },
          body: JSON.stringify({
            name: params.name,
            model: params.model,
            system: params.systemPrompt,
            mcp_servers: [
              {
                type: "url",
                name: "mcpfs",
                url: params.mcpUrl,
                authorization_token: params.scopedToken,
              },
            ],
          }),
        },
        params.fetchImpl,
      );
      if (!res.ok) {
        return { status: `remote_http_${res.status}` };
      }
      const parsed: unknown = await res.json().catch(() => null);
      const id = isRecord(parsed) && typeof parsed.id === "string" ? parsed.id : undefined;
      return { ...(id ? { id } : {}), status: "registered" };
    }

    if (params.provider === "cloudflare" && params.endpointUrl) {
      const res = await fetchWithTimeout(
        params.endpointUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${params.credential}`,
          },
          body: JSON.stringify({
            action: "register",
            name: params.name,
            model: params.model,
            systemPrompt: params.systemPrompt,
            skills: params.skills,
            workspace: params.workspace,
            mcpServers: [
              {
                name: "mcpfs",
                url: params.mcpUrl,
                authorization: `Bearer ${params.scopedToken}`,
              },
            ],
          }),
        },
        params.fetchImpl,
      );
      if (!res.ok) {
        return { status: `remote_http_${res.status}` };
      }
      const parsed: unknown = await res.json().catch(() => null);
      const id = isRecord(parsed) && typeof parsed.id === "string" ? parsed.id : undefined;
      return { ...(id ? { id } : {}), status: "registered" };
    }
  } catch {
    return { status: "registration_deferred" };
  }
  return { status: "local_only" };
}

export async function executeAccountAgentAction(params: {
  readonly storage: AgentStorageLike;
  readonly env: unknown;
  readonly sessionLock: AsyncMutex;
  readonly armPruneSessions: (atMs: number) => Promise<unknown>;
  readonly rescheduleSessionsAlarm: () => Promise<void>;
  readonly userId: string;
  readonly action: AgentAction;
  readonly selfOrigin: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<AgentActionResult> {
  const { storage, env, sessionLock, userId, action, selfOrigin } = params;
  const fetchImpl = params.fetchImpl ?? fetch;
  await ensureAccountMetaRow(storage.sql, userId);
  const mcpUrl = resolveAccountMcpUrl(selfOrigin, userId);

  if (action.op === "list") {
    const rows = listAgentRows(storage.sql);
    const connectedProviders = readConnectedProviderIds(storage.sql);
    return { agents: rows.map((row) => rowToPublicAgent(row, mcpUrl, connectedProviders)) };
  }

  if (action.op === "create") {
    return createAgent({
      storage,
      env,
      sessionLock,
      armPruneSessions: params.armPruneSessions,
      userId,
      input: action.input,
      selfOrigin,
      mcpUrl,
      fetchImpl,
    });
  }

  if (action.op === "update") {
    return updateAgent({
      storage,
      env,
      sessionLock,
      armPruneSessions: params.armPruneSessions,
      rescheduleSessionsAlarm: params.rescheduleSessionsAlarm,
      userId,
      id: action.id,
      input: action.input,
      selfOrigin,
      mcpUrl,
    });
  }

  if (action.op === "delete") {
    return deleteAgent({
      storage,
      sessionLock,
      rescheduleSessionsAlarm: params.rescheduleSessionsAlarm,
      id: action.id,
    });
  }

  return runAgent({
    storage,
    env,
    userId,
    id: action.id,
    input: action.input,
    selfOrigin,
    mcpUrl,
    fetchImpl,
  });
}

async function createAgent(params: {
  storage: AgentStorageLike;
  env: unknown;
  sessionLock: AsyncMutex;
  armPruneSessions: (atMs: number) => Promise<unknown>;
  userId: string;
  input: AgentCreateInput;
  selfOrigin: string;
  mcpUrl: string;
  fetchImpl: typeof fetch;
}): Promise<AgentCreateResult> {
  const { storage, env, sessionLock, userId, input, selfOrigin, mcpUrl, fetchImpl } = params;
  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);
  const agentId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const scopedToken = generateDeviceToken(userId);
  const tokenHash = await sha256Hex(scopedToken);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtMs = nowMs + DEFAULT_SESSION_TTL_SECONDS * 1000;
  const expiresAtIso = new Date(expiresAtMs).toISOString();

  const mcpTokenEnc = await encryptAgentSecret({
    secret: scopedToken,
    purpose: "agent-mcp-token",
    userId,
    agentId,
    masterKey,
  });

  const providerSecretEnc = input.providerCredential
    ? await encryptAgentSecret({
        secret: input.providerCredential,
        purpose: "agent-provider-secret",
        userId,
        agentId,
        masterKey,
      })
    : null;

  let remoteRegistration: { id?: string; status: string } | undefined;
  if (input.providerCredential && input.registerRemote !== false && input.provider !== "custom") {
    remoteRegistration = await registerRemoteAgentBestEffort({
      env: params.env,
      provider: input.provider,
      endpointUrl: input.endpointUrl ?? null,
      credential: input.providerCredential,
      name: input.name,
      model: input.model,
      systemPrompt: input.systemPrompt,
      mcpUrl,
      scopedToken,
      skills: input.skills,
      workspace: input.workspace ?? null,
      fetchImpl,
    });
  }

  const normalizedAllowed = normalizeAllowedServers(input.allowedServers) ?? [];
  const allowedJson = JSON.stringify(normalizedAllowed);
  const skillsJson = JSON.stringify(input.skills);
  const deviceName = `agent:${input.name}`.slice(0, 128);

  const inserted = await sessionLock.runExclusive(async () => {
    const prevEarliest = queryEarliestSessionExpiry(storage.sql);
    const alarmAt = computeNextPruneAlarmTime(
      computeEarliestPruneTarget(prevEarliest, expiresAtMs),
      nowMs,
    );
    if (alarmAt !== null) {
      await params.armPruneSessions(alarmAt);
    }

    storage.transactionSync(() => {
      storage.sql.exec(
        `INSERT INTO device_sessions
          (device_id, device_name, kind, token_hash, created_at, expires_at_ms, allowed_servers_json)
         VALUES (?, ?, 'agent', ?, ?, ?, ?)`,
        deviceId,
        deviceName,
        tokenHash,
        nowIso,
        expiresAtMs,
        allowedJson,
      );
      storage.sql.exec(
        `INSERT INTO agents
          (id, name, provider, model, system_prompt, endpoint_url, remote_agent_id,
           allowed_servers_json, skills_json, workspace, session_device_id,
           mcp_token_enc, provider_secret_enc, has_credentials, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        agentId,
        input.name,
        input.provider,
        input.model,
        input.systemPrompt,
        input.endpointUrl ?? null,
        remoteRegistration?.id ?? null,
        allowedJson,
        skillsJson,
        input.workspace ?? null,
        deviceId,
        mcpTokenEnc,
        providerSecretEnc,
        providerSecretEnc ? 1 : 0,
        nowIso,
        nowIso,
      );
    });
    return readAgentRow(storage.sql, agentId);
  });

  if (!inserted) {
    throw new HttpError(500, "Failed to persist agent record");
  }

  return {
    agent: rowToPublicAgent(inserted, mcpUrl),
    mcpConnection: {
      url: mcpUrl,
      token: scopedToken,
      deviceId,
      expiresAt: expiresAtIso,
    },
    ...(remoteRegistration ? { remoteRegistration } : {}),
  };
}

async function mintFreshAgentSessionMaterial(params: {
  userId: string;
  agentId: string;
  masterKey: string;
  mcpUrl: string;
  expiresAtMs: number;
}): Promise<{
  deviceId: string;
  tokenHash: string;
  tokenEnc: string;
  connection: AgentMcpConnection;
}> {
  const deviceId = crypto.randomUUID();
  const token = generateDeviceToken(params.userId);
  const [tokenHash, tokenEnc] = await Promise.all([
    sha256Hex(token),
    encryptAgentSecret({
      secret: token,
      purpose: "agent-mcp-token",
      userId: params.userId,
      agentId: params.agentId,
      masterKey: params.masterKey,
    }),
  ]);
  return {
    deviceId,
    tokenHash,
    tokenEnc,
    connection: {
      url: params.mcpUrl,
      token,
      deviceId,
      expiresAt: new Date(params.expiresAtMs).toISOString(),
    },
  };
}

async function updateAgent(params: {
  storage: AgentStorageLike;
  env: unknown;
  sessionLock: AsyncMutex;
  armPruneSessions: (atMs: number) => Promise<unknown>;
  rescheduleSessionsAlarm: () => Promise<void>;
  userId: string;
  id: string;
  input: AgentUpdateInput;
  selfOrigin: string;
  mcpUrl: string;
}): Promise<AgentUpdateResult> {
  const { storage, env, sessionLock, userId, id, input, selfOrigin, mcpUrl } = params;
  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);

  const preEncryptedProviderSecret =
    !input.clearCredentials && input.providerCredential
      ? await encryptAgentSecret({
          secret: input.providerCredential,
          purpose: "agent-provider-secret",
          userId,
          agentId: id,
          masterKey,
        })
      : null;

  return sessionLock.runExclusive(async () => {
    const current = readAgentRow(storage.sql, id);
    if (!current) {
      throw new HttpError(404, `Unknown agent "${id}"`, undefined, "agent_not_found");
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + DEFAULT_SESSION_TTL_SECONDS * 1000;

    const nextName = input.name ?? current.name;
    const nextModel = input.model ?? current.model;
    const nextPrompt = input.systemPrompt ?? current.system_prompt;
    const nextEndpoint =
      input.endpointUrl !== undefined ? input.endpointUrl : current.endpoint_url;
    const nextAllowed =
      input.allowedServers !== undefined
        ? (normalizeAllowedServers(input.allowedServers) ?? [])
        : parseStringArrayJson(current.allowed_servers_json);
    const nextAllowedJson = JSON.stringify(nextAllowed);
    const nextSkillsJson =
      input.skills !== undefined ? JSON.stringify(input.skills) : current.skills_json;
    const nextWorkspace = input.workspace !== undefined ? input.workspace : current.workspace;
    const nextStatus: AgentStatus = input.status ?? parseStatus(current.status);

    let nextProviderSecretEnc = current.provider_secret_enc;
    let nextHasCreds = current.has_credentials;
    if (input.clearCredentials) {
      nextProviderSecretEnc = null;
      nextHasCreds = 0;
    } else if (preEncryptedProviderSecret) {
      nextProviderSecretEnc = preEncryptedProviderSecret;
      nextHasCreds = 1;
    }

    const currentSessionAlive =
      current.session_device_id !== null &&
      hasLiveDeviceSession(storage.sql, current.session_device_id, nowMs);
    const allowedChanged = nextAllowedJson !== current.allowed_servers_json;
    const needsFreshSession =
      nextStatus === "active" &&
      (current.status !== "active" ||
        !currentSessionAlive ||
        input.rotateToken === true ||
        allowedChanged);

    let minted:
      | {
          deviceId: string;
          tokenHash: string;
          tokenEnc: string;
          connection: AgentMcpConnection;
        }
      | undefined;

    if (needsFreshSession) {
      minted = await mintFreshAgentSessionMaterial({
        userId,
        agentId: id,
        masterKey,
        mcpUrl,
        expiresAtMs,
      });
      const prevEarliest = queryEarliestSessionExpiry(storage.sql);
      const alarmAt = computeNextPruneAlarmTime(
        computeEarliestPruneTarget(prevEarliest, expiresAtMs),
        nowMs,
      );
      if (alarmAt !== null) {
        await params.armPruneSessions(alarmAt);
      }
    }

    let nextSessionDeviceId = current.session_device_id;
    let nextMcpTokenEnc = current.mcp_token_enc;

    storage.transactionSync(() => {
      if (nextStatus === "paused") {
        if (current.session_device_id) {
          backfillCallLogForDeviceId(storage.sql, current.session_device_id);
          storage.sql.exec(
            "DELETE FROM device_sessions WHERE device_id = ?",
            current.session_device_id,
          );
        }
        nextSessionDeviceId = null;
        nextMcpTokenEnc = null;
      } else if (minted) {
        if (current.session_device_id) {
          backfillCallLogForDeviceId(storage.sql, current.session_device_id);
          storage.sql.exec(
            "DELETE FROM device_sessions WHERE device_id = ?",
            current.session_device_id,
          );
        }
        storage.sql.exec(
          `INSERT INTO device_sessions
            (device_id, device_name, kind, token_hash, created_at, expires_at_ms, allowed_servers_json)
           VALUES (?, ?, 'agent', ?, ?, ?, ?)`,
          minted.deviceId,
          `agent:${nextName}`.slice(0, 128),
          minted.tokenHash,
          nowIso,
          expiresAtMs,
          nextAllowedJson,
        );
        nextSessionDeviceId = minted.deviceId;
        nextMcpTokenEnc = minted.tokenEnc;
      } else if (current.session_device_id && nextName !== current.name) {
        storage.sql.exec(
          "UPDATE device_sessions SET device_name = ? WHERE device_id = ?",
          `agent:${nextName}`.slice(0, 128),
          current.session_device_id,
        );
      }

      storage.sql.exec(
        `UPDATE agents
         SET name = ?, model = ?, system_prompt = ?, endpoint_url = ?,
             allowed_servers_json = ?, skills_json = ?, workspace = ?,
             session_device_id = ?, mcp_token_enc = ?, provider_secret_enc = ?,
             has_credentials = ?, status = ?, updated_at = ?
         WHERE id = ?`,
        nextName,
        nextModel,
        nextPrompt,
        nextEndpoint,
        nextAllowedJson,
        nextSkillsJson,
        nextWorkspace,
        nextSessionDeviceId,
        nextMcpTokenEnc,
        nextProviderSecretEnc,
        nextHasCreds,
        nextStatus,
        nowIso,
        id,
      );
    });

    if (nextStatus === "paused" || needsFreshSession) {
      await params.rescheduleSessionsAlarm();
    }

    const updated = readAgentRow(storage.sql, id);
    if (!updated) {
      throw new HttpError(404, `Unknown agent "${id}"`, undefined, "agent_not_found");
    }

    return {
      agent: rowToPublicAgent(updated, mcpUrl),
      ...(minted ? { mcpConnection: minted.connection } : {}),
    };
  });
}

async function deleteAgent(params: {
  storage: AgentStorageLike;
  sessionLock: AsyncMutex;
  rescheduleSessionsAlarm: () => Promise<void>;
  id: string;
}): Promise<{ deleted: true; id: string; revokedDeviceId: string | null }> {
  const { storage, sessionLock, id } = params;
  const revokedDeviceId = await sessionLock.runExclusive(async () => {
    const existing = readAgentRow(storage.sql, id);
    if (!existing) {
      throw new HttpError(404, `Unknown agent "${id}"`, undefined, "agent_not_found");
    }
    storage.transactionSync(() => {
      if (existing.session_device_id) {
        backfillCallLogForDeviceId(storage.sql, existing.session_device_id);
        storage.sql.exec(
          "DELETE FROM device_sessions WHERE device_id = ?",
          existing.session_device_id,
        );
      }
      storage.sql.exec("DELETE FROM agents WHERE id = ?", id);
    });
    await params.rescheduleSessionsAlarm();
    return existing.session_device_id;
  });

  return { deleted: true, id, revokedDeviceId };
}

async function runAgent(params: {
  storage: AgentStorageLike;
  env: unknown;
  userId: string;
  id: string;
  input: AgentRunInput;
  selfOrigin: string;
  mcpUrl: string;
  fetchImpl: typeof fetch;
}): Promise<AgentRunResult> {
  const { storage, env, userId, id, input, selfOrigin, mcpUrl, fetchImpl } = params;
  const startMs = Date.now();
  const row = readAgentRow(storage.sql, id);
  if (!row) {
    throw new HttpError(404, `Unknown agent "${id}"`, undefined, "agent_not_found");
  }
  if (
    row.status !== "active" ||
    !row.session_device_id ||
    !row.mcp_token_enc ||
    !hasLiveDeviceSession(storage.sql, row.session_device_id, startMs)
  ) {
    throw new HttpError(
      409,
      "Agent is paused or revoked. Resume the agent before dispatching tasks.",
      undefined,
      "agent_not_active",
    );
  }

  const provider = parseProvider(row.provider);
  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);

  const scopedMcpToken = await decryptAgentSecret({
    envelopeJson: row.mcp_token_enc,
    purpose: "agent-mcp-token",
    userId,
    agentId: id,
    masterKey,
  });
  if (!scopedMcpToken) {
    throw new HttpError(500, "Agent MCP session credential could not be unwrapped");
  }

  const legacyAgentSecret = row.provider_secret_enc
    ? await decryptAgentSecret({
        envelopeJson: row.provider_secret_enc,
        purpose: "agent-provider-secret",
        userId,
        agentId: id,
        masterKey,
      })
    : null;

  let accountProvider =
    provider === "claude" || provider === "cloudflare" || provider === "openai"
      ? await resolveDecryptedProviderCredential({
          sql: storage.sql,
          env,
          userId,
          selfOrigin,
          id: provider,
          fetchImpl,
        })
      : null;

  const providerSecret = accountProvider?.secret ?? legacyAgentSecret;
  const effectiveEndpointUrl = row.endpoint_url ?? accountProvider?.endpointUrl ?? null;

  if (provider === "claude" && !providerSecret) {
    throw new HttpError(
      400,
      `Connect ${providerCatalogLabel("claude")} in Settings before running this agent.`,
      undefined,
      "provider_not_connected",
      { provider: "claude", connectUrl: "/settings#providers" },
    );
  }
  if (provider === "openai" && !providerSecret) {
    throw new HttpError(
      400,
      `Connect ${providerCatalogLabel("openai")} in Settings before running this agent.`,
      undefined,
      "provider_not_connected",
      { provider: "openai", connectUrl: "/settings#providers" },
    );
  }
  if (provider === "cloudflare" && (!effectiveEndpointUrl || !providerSecret)) {
    throw new HttpError(
      400,
      `Connect ${providerCatalogLabel("cloudflare")} in Settings before running this agent.`,
      undefined,
      "provider_not_connected",
      { provider: "cloudflare", connectUrl: "/settings#providers" },
    );
  }
  if (provider === "custom" && !effectiveEndpointUrl) {
    throw new HttpError(
      400,
      "Configure an HTTPS endpoint URL on this custom agent to dispatch runs, or connect your external runtime directly using the scoped MCP URL.",
      undefined,
      "missing_agent_endpoint",
    );
  }

  const accountSecrets = await collectStoredAccountSecretPatterns(storage.sql, env, userId, selfOrigin);
  let allSecrets = collectRedactionPatterns(
    [],
    [
      ...accountSecrets,
      scopedMcpToken,
      ...(providerSecret ? [providerSecret] : []),
      ...(accountProvider?.authType === "oauth" ? [accountProvider.refreshToken] : []),
    ],
  );

  const effectiveSystem = buildEffectiveSystemPrompt(row);
  const skills = parseStringArrayJson(row.skills_json);
  const runId = crypto.randomUUID();

  const buildUpstreamRequest = (
    cred: typeof accountProvider,
    secretVal: string | null,
  ): {
    targetUrl: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  } => {
    if (provider === "claude") {
      const isOAuth = cred?.authType === "oauth";
      return {
        targetUrl: effectiveEndpointUrl ?? resolveClaudeApiUrl(params.env, "/v1/messages"),
        headers: isOAuth
          ? {
              "Content-Type": "application/json",
              Authorization: `Bearer ${secretVal ?? ""}`,
              "anthropic-version": "2023-06-01",
              "anthropic-beta": "oauth-2025-04-20,mcp-client-2025-04-04",
            }
          : {
              "Content-Type": "application/json",
              "x-api-key": secretVal ?? "",
              "anthropic-version": "2023-06-01",
              "anthropic-beta": "mcp-client-2025-04-04",
            },
        body: {
          model: row.model,
          max_tokens: 2048,
          ...(effectiveSystem ? { system: effectiveSystem } : {}),
          messages: [{ role: "user", content: input.prompt }],
          mcp_servers: [
            {
              type: "url",
              name: "mcpfs",
              url: mcpUrl,
              authorization_token: scopedMcpToken,
            },
          ],
        },
      };
    }

    if (provider === "openai") {
      const isOAuth = cred?.authType === "oauth";
      return {
        targetUrl:
          effectiveEndpointUrl ??
          (isOAuth
            ? resolveOpenAiCodexApiUrl(params.env)
            : resolveOpenAiApiUrl(params.env, "/v1/responses")),
        headers: isOAuth
          ? {
              "Content-Type": "application/json",
              Authorization: `Bearer ${secretVal ?? ""}`,
              ...(cred.accountId ? { "chatgpt-account-id": cred.accountId } : {}),
              "OpenAI-Beta": "responses=experimental",
            }
          : {
              "Content-Type": "application/json",
              Authorization: `Bearer ${secretVal ?? ""}`,
            },
        body: {
          model: row.model,
          ...(effectiveSystem ? { instructions: effectiveSystem } : {}),
          input: input.prompt,
          tools: [
            {
              type: "mcp",
              server_label: "mcpfs",
              server_url: mcpUrl,
              headers: { Authorization: `Bearer ${scopedMcpToken}` },
              require_approval: "never",
            },
          ],
        },
      };
    }

    return {
      targetUrl: effectiveEndpointUrl ?? "",
      headers: {
        "Content-Type": "application/json",
        ...(secretVal ? { Authorization: `Bearer ${secretVal}` } : {}),
      },
      body: {
        runId,
        agentId: row.remote_agent_id ?? row.id,
        name: row.name,
        provider,
        model: row.model,
        systemPrompt: effectiveSystem,
        prompt: input.prompt,
        skills,
        workspace: row.workspace,
        mcpServers: [
          {
            name: "mcpfs",
            url: mcpUrl,
            authorization: `Bearer ${scopedMcpToken}`,
          },
        ],
      },
    };
  };

  let upstream = buildUpstreamRequest(accountProvider, providerSecret);
  let res: Response;
  try {
    res = await fetchWithTimeout(
      upstream.targetUrl,
      { method: "POST", headers: upstream.headers, body: JSON.stringify(upstream.body) },
      fetchImpl,
    );
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new HttpError(502, `Agent dispatch failed: ${redactString(rawMsg, allSecrets)}`);
  }

  // On 401 with an OAuth-paired provider, force-refresh tokens once and retry.
  if (
    res.status === 401 &&
    accountProvider?.authType === "oauth" &&
    (provider === "claude" || provider === "openai")
  ) {
    await res.body?.cancel().catch(() => undefined);
    const refreshed = await resolveDecryptedProviderCredential({
      sql: storage.sql,
      env,
      userId,
      selfOrigin,
      id: provider,
      fetchImpl,
      forceRefresh: true,
    });
    if (refreshed) {
      accountProvider = refreshed;
      allSecrets = collectRedactionPatterns(
        [],
        [
          ...allSecrets,
          refreshed.secret,
          ...(refreshed.authType === "oauth" ? [refreshed.refreshToken] : []),
        ],
      );
      upstream = buildUpstreamRequest(refreshed, refreshed.secret);
      try {
        res = await fetchWithTimeout(
          upstream.targetUrl,
          { method: "POST", headers: upstream.headers, body: JSON.stringify(upstream.body) },
          fetchImpl,
        );
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        throw new HttpError(502, `Agent dispatch failed: ${redactString(rawMsg, allSecrets)}`);
      }
    }
  }

  if (res.status >= 300 && res.status < 400) {
    throw new HttpError(
      502,
      "Agent upstream attempted an HTTP redirect; refusing to forward credentials.",
    );
  }

  const rawText = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    // Non-JSON response body handled as text.
  }

  const durationMs = Math.max(0, Date.now() - startMs);
  if (!res.ok) {
    const safeErr = redactString(rawText.slice(0, 500) || `HTTP ${res.status}`, allSecrets);
    throw new HttpError(502, `Agent provider returned HTTP ${res.status}: ${safeErr}`);
  }

  const extracted = extractTextFromUpstreamBody(parsed, rawText);
  return {
    runId,
    agentId: row.id,
    provider,
    status: res.status === 202 ? "queued" : "completed",
    output: redactString(extracted.output, allSecrets),
    ...(extracted.remoteRunId ? { remoteRunId: extracted.remoteRunId } : {}),
    at: new Date().toISOString(),
    durationMs,
  };
}
