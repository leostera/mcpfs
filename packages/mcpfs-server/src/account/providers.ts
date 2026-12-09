import { decryptJsonEnvelope, encryptJsonEnvelope } from "../secrets";
import {
  HttpError,
  isRecord,
  type AccountProviderId,
  type ProviderAction,
  type ProviderActionResult,
  type ProviderUpsertInput,
  type PublicProviderInfo,
} from "../types";
import { resolveMasterKeyForEnv } from "./oauth-flow";
import type { SqlExecLike } from "./store";

export interface ProviderStorageLike {
  readonly sql: SqlExecLike;
  transactionSync<T>(fn: () => T): T;
}

interface ProviderRow {
  [key: string]: SqlStorageValue;
  id: string;
  label: string;
  config_json: string;
  secret_enc: string;
  connected_at: number;
  updated_at: number;
}

interface StoredProviderConfig {
  readonly keyHint?: string;
  readonly accountId?: string;
  readonly endpointUrl?: string;
}

export interface DecryptedProviderCredential {
  readonly secret: string;
  readonly accountId?: string;
  readonly endpointUrl?: string;
}

export const PROVIDER_CATALOG: ReadonlyArray<{
  readonly id: AccountProviderId;
  readonly label: string;
}> = [
  { id: "cloudflare", label: "Cloudflare" },
  { id: "claude", label: "Claude" },
  { id: "openai", label: "OpenAI / Codex" },
];

export function providerCatalogLabel(id: AccountProviderId): string {
  return PROVIDER_CATALOG.find((p) => p.id === id)?.label ?? id;
}

/**
 * Mask a provider API key/token for display, exposing at most the last 4 characters
 * and a standard non-secret key prefix when the key is sufficiently long.
 */
export function buildProviderKeyHint(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 4) return "••••";
  const tail = trimmed.slice(-4);
  if (trimmed.length >= 16) {
    if (trimmed.startsWith("sk-ant-")) return `sk-ant-…${tail}`;
    if (trimmed.startsWith("sk-proj-")) return `sk-proj-…${tail}`;
    if (trimmed.startsWith("sk-")) return `sk-…${tail}`;
  }
  return `••••${tail}`;
}

function parseProviderConfigJson(raw: string): StoredProviderConfig {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    return {
      ...(typeof parsed.keyHint === "string" && parsed.keyHint ? { keyHint: parsed.keyHint } : {}),
      ...(typeof parsed.accountId === "string" && parsed.accountId
        ? { accountId: parsed.accountId }
        : {}),
      ...(typeof parsed.endpointUrl === "string" && parsed.endpointUrl
        ? { endpointUrl: parsed.endpointUrl }
        : {}),
    };
  } catch {
    return {};
  }
}

function readProviderRow(sql: SqlExecLike, id: AccountProviderId): ProviderRow | null {
  return (
    sql
      .exec<ProviderRow>(
        `SELECT id, label, config_json, secret_enc, connected_at, updated_at
         FROM providers
         WHERE id = ?`,
        id,
      )
      .toArray()[0] ?? null
  );
}

function rowToPublicProvider(
  id: AccountProviderId,
  label: string,
  row: ProviderRow | null,
): PublicProviderInfo {
  if (!row) {
    return { id, label, connected: false };
  }
  const cfg = parseProviderConfigJson(row.config_json);
  return {
    id,
    label,
    connected: true,
    ...(cfg.keyHint ? { keyHint: cfg.keyHint } : {}),
    ...(cfg.accountId ? { accountId: cfg.accountId } : {}),
    ...(cfg.endpointUrl ? { endpointUrl: cfg.endpointUrl } : {}),
    connectedAt: new Date(row.connected_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export function listAccountProviders(sql: SqlExecLike): PublicProviderInfo[] {
  let rows: ProviderRow[] = [];
  try {
    rows = sql
      .exec<ProviderRow>(
        `SELECT id, label, config_json, secret_enc, connected_at, updated_at
         FROM providers`,
      )
      .toArray();
  } catch {
    rows = [];
  }
  const byId = new Map<string, ProviderRow>();
  for (const row of rows) {
    byId.set(row.id, row);
  }
  return PROVIDER_CATALOG.map((entry) =>
    rowToPublicProvider(entry.id, entry.label, byId.get(entry.id) ?? null),
  );
}

export function readConnectedProviderIds(sql: SqlExecLike): ReadonlySet<AccountProviderId> {
  const connected = new Set<AccountProviderId>();
  try {
    const rows = sql
      .exec<{ [key: string]: SqlStorageValue; id: string }>("SELECT id FROM providers")
      .toArray();
    for (const row of rows) {
      if (row.id === "cloudflare" || row.id === "claude" || row.id === "openai") {
        connected.add(row.id);
      }
    }
  } catch {
    // Table not initialized in minimal unit-test stubs.
  }
  return connected;
}

async function upsertAccountProvider(params: {
  storage: ProviderStorageLike;
  env: unknown;
  userId: string;
  id: AccountProviderId;
  input: ProviderUpsertInput;
  selfOrigin: string;
}): Promise<{ provider: PublicProviderInfo }> {
  const { storage, env, userId, id, input, selfOrigin } = params;
  const label = providerCatalogLabel(id);
  const existing = readProviderRow(storage.sql, id);
  const prevCfg = existing ? parseProviderConfigJson(existing.config_json) : {};

  const nextEndpoint =
    input.endpointUrl !== undefined ? (input.endpointUrl ?? undefined) : prevCfg.endpointUrl;
  const nextAccountId =
    input.accountId !== undefined ? (input.accountId ?? undefined) : prevCfg.accountId;

  if (id === "cloudflare" && !nextEndpoint) {
    throw new HttpError(400, "Cloudflare requires an endpoint URL.");
  }

  const masterKey = resolveMasterKeyForEnv(env, selfOrigin);
  let nextSecretEnc: string;
  let nextKeyHint: string | undefined;

  if (input.apiKey !== undefined) {
    nextSecretEnc = await encryptJsonEnvelope({
      payload: { secret: input.apiKey },
      purpose: "account-provider-secret",
      accountId: userId,
      serverName: `provider:${id}`,
      masterKeyMaterial: masterKey,
    });
    nextKeyHint = buildProviderKeyHint(input.apiKey);
  } else if (existing) {
    // Re-wrap preserved ciphertext or keep existing encrypted envelope untouched
    nextSecretEnc = existing.secret_enc;
    nextKeyHint = prevCfg.keyHint;
  } else {
    throw new HttpError(400, "API key or token is required.");
  }

  const nextConfig: StoredProviderConfig = {
    ...(nextKeyHint ? { keyHint: nextKeyHint } : {}),
    ...(nextAccountId ? { accountId: nextAccountId } : {}),
    ...(nextEndpoint ? { endpointUrl: nextEndpoint } : {}),
  };

  const nowMs = Date.now();
  const connectedAt = existing ? existing.connected_at : nowMs;
  storage.sql.exec(
    `INSERT INTO providers (id, label, config_json, secret_enc, connected_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       label = excluded.label,
       config_json = excluded.config_json,
       secret_enc = excluded.secret_enc,
       updated_at = excluded.updated_at`,
    id,
    label,
    JSON.stringify(nextConfig),
    nextSecretEnc,
    connectedAt,
    nowMs,
  );

  const saved = readProviderRow(storage.sql, id);
  return { provider: rowToPublicProvider(id, label, saved) };
}

function deleteAccountProvider(
  sql: SqlExecLike,
  id: AccountProviderId,
): { deleted: true; id: AccountProviderId } {
  sql.exec("DELETE FROM providers WHERE id = ?", id);
  return { deleted: true, id };
}

export async function resolveDecryptedProviderCredential(params: {
  sql: SqlExecLike;
  env: unknown;
  userId: string;
  selfOrigin: string;
  id: AccountProviderId;
}): Promise<DecryptedProviderCredential | null> {
  let row: ProviderRow | null = null;
  try {
    row = readProviderRow(params.sql, params.id);
  } catch {
    return null;
  }
  if (!row) return null;
  const masterKey = resolveMasterKeyForEnv(params.env, params.selfOrigin);
  const raw = await decryptJsonEnvelope({
    envelopeJson: row.secret_enc,
    purpose: "account-provider-secret",
    accountId: params.userId,
    serverName: `provider:${params.id}`,
    masterKeyMaterial: masterKey,
  });
  if (!isRecord(raw) || typeof raw.secret !== "string" || raw.secret.length === 0) {
    return null;
  }
  const cfg = parseProviderConfigJson(row.config_json);
  return {
    secret: raw.secret,
    ...(cfg.accountId ? { accountId: cfg.accountId } : {}),
    ...(cfg.endpointUrl ? { endpointUrl: cfg.endpointUrl } : {}),
  };
}

export async function executeAccountProviderAction(params: {
  storage: ProviderStorageLike;
  env: unknown;
  userId: string;
  action: ProviderAction;
  selfOrigin: string;
}): Promise<ProviderActionResult> {
  const { storage, env, userId, action, selfOrigin } = params;
  switch (action.op) {
    case "list":
      return { providers: listAccountProviders(storage.sql) };
    case "upsert":
      return upsertAccountProvider({
        storage,
        env,
        userId,
        id: action.id,
        input: action.input,
        selfOrigin,
      });
    case "delete":
      return deleteAccountProvider(storage.sql, action.id);
  }
}
