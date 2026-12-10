/**
 * Commit-SHA-keyed immutable caching layer on top of Cloudflare Artifacts Git repos.
 *
 * Security & freshness invariants:
 * - Every Workers Cache API key includes the account-scoped internal `repoName`
 *   (which embeds the user's unique `userSlug`) AND the exact 40-hex Git commit OID.
 * - Callers MUST authenticate the user and verify ownership of `repoName` BEFORE
 *   touching this cache.
 * - Minted Artifacts tokens are NEVER written to Workers Cache API or DO SQLite;
 *   they live strictly in an ephemeral per-DO in-memory `RepoReadTokenCache`.
 * - Git trees and blobs are immutable per commit OID, so `Cache-Control: immutable`
 *   never serves stale data after a CLI `git push` or Web/MCP write.
 */

import {
  isRecord,
  type RepoFileHistoryResult,
  type RepoFileReadResult,
  type SkillsListResult,
  type WorkspaceLastCommit,
  type WorkspaceTreeResult,
} from "../types.js";

const COMMIT_OID_RE = /^[0-9a-f]{40}$/i;
const DEFAULT_CACHE_ORIGIN = ["https", "mcpfs.xyz"].join("://");
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const TOKEN_REFRESH_LEAD_MS = 5 * 60_000;
const MAX_PREWARM_FILE_BYTES = 256 * 1024;
const MAX_PREWARM_FILES = 64;

export interface ArtifactsEdgeCacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface RepoSummaryRecord {
  readonly lastCommit: WorkspaceLastCommit | null;
  readonly fileCount: number;
}

export interface CachedReadToken {
  readonly remote: string;
  readonly token: string;
  readonly expiresAtMs: number;
}

export type WaitUntilLike = (promise: Promise<unknown>) => void;

export interface ArtifactsCacheContext {
  readonly edgeCache?: ArtifactsEdgeCacheLike | null;
  readonly cacheOrigin?: string;
  readonly waitUntil?: WaitUntilLike;
  readonly readTokens?: RepoReadTokenCache;
  readonly sql?: SqlStorage;
}

export function isValidCommitOid(value: string | null | undefined): value is string {
  return typeof value === "string" && COMMIT_OID_RE.test(value);
}

export function normalizeCommitHint(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  return COMMIT_OID_RE.test(trimmed) ? trimmed : undefined;
}

export function resolveWorkersDefaultCache(): ArtifactsEdgeCacheLike | null {
  try {
    if (typeof caches !== "undefined" && caches?.default) {
      return caches.default;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveOrigin(origin?: string): string {
  if (!origin) return DEFAULT_CACHE_ORIGIN;
  try {
    return new URL(origin).origin;
  } catch {
    return DEFAULT_CACHE_ORIGIN;
  }
}

export function buildRepoSummaryCacheUrl(
  repoName: string,
  commitOid: string,
  origin?: string,
): string {
  return `${resolveOrigin(origin)}/_artifacts_cache/v1/${encodeURIComponent(repoName)}/${commitOid.toLowerCase()}/summary`;
}

export function buildSkillsListCacheUrl(
  repoName: string,
  commitOid: string,
  origin?: string,
): string {
  return `${resolveOrigin(origin)}/_artifacts_cache/v1/${encodeURIComponent(repoName)}/${commitOid.toLowerCase()}/skills`;
}

export function buildWorkspaceTreeCacheUrl(
  repoName: string,
  commitOid: string,
  origin?: string,
): string {
  return `${resolveOrigin(origin)}/_artifacts_cache/v1/${encodeURIComponent(repoName)}/${commitOid.toLowerCase()}/tree`;
}

export function buildRepoFileCacheUrl(
  repoName: string,
  commitOid: string,
  relPath: string,
  origin?: string,
): string {
  return `${resolveOrigin(origin)}/_artifacts_cache/v1/${encodeURIComponent(repoName)}/${commitOid.toLowerCase()}/file/${encodeURIComponent(relPath)}`;
}

export function buildRepoFileHistoryCacheUrl(
  repoName: string,
  commitOid: string,
  relPath: string,
  origin?: string,
): string {
  return `${resolveOrigin(origin)}/_artifacts_cache/v1/${encodeURIComponent(repoName)}/${commitOid.toLowerCase()}/history/${encodeURIComponent(relPath)}`;
}

async function readCachedJson<T>(
  cache: ArtifactsEdgeCacheLike | null | undefined,
  url: string,
  validate: (val: unknown) => val is T,
): Promise<T | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(new Request(url, { method: "GET" }));
    if (!hit || !hit.ok) return null;
    const parsed: unknown = await hit.json();
    return validate(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function scheduleEdgePut(
  cache: ArtifactsEdgeCacheLike | null | undefined,
  waitUntil: WaitUntilLike | undefined,
  url: string,
  payload: unknown,
): void {
  if (!cache) return;
  try {
    const body = JSON.stringify(payload);
    const res = new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": IMMUTABLE_CACHE_CONTROL,
      },
    });
    const op = cache.put(new Request(url, { method: "GET" }), res).catch(() => undefined);
    if (waitUntil) {
      waitUntil(op);
    }
  } catch {
    // Best-effort cache population; never fail live requests.
  }
}

function isRepoSummaryRecord(val: unknown): val is RepoSummaryRecord {
  if (!isRecord(val)) return false;
  return (
    typeof val.fileCount === "number" &&
    (val.lastCommit === null || isRecord(val.lastCommit))
  );
}

function isSkillsListPayload(val: unknown): val is SkillsListResult {
  if (!isRecord(val)) return false;
  return (
    typeof val.repo === "string" &&
    Array.isArray(val.skills) &&
    Array.isArray(val.files) &&
    Array.isArray(val.commits)
  );
}

function isWorkspaceTreePayload(val: unknown): val is WorkspaceTreeResult {
  if (!isRecord(val)) return false;
  return (
    typeof val.workspace === "string" &&
    typeof val.repo === "string" &&
    Array.isArray(val.files) &&
    Array.isArray(val.commits)
  );
}

function isRepoFileReadPayload(val: unknown): val is RepoFileReadResult {
  if (!isRecord(val)) return false;
  return (
    typeof val.path === "string" &&
    typeof val.size === "number" &&
    typeof val.isBinary === "boolean" &&
    typeof val.sha256 === "string"
  );
}

function isRepoFileHistoryPayload(val: unknown): val is RepoFileHistoryResult {
  if (!isRecord(val)) return false;
  if (typeof val.path !== "string") return false;
  if (val.commit !== null && typeof val.commit !== "string") return false;
  if (!Array.isArray(val.commits)) return false;
  return val.commits.every(
    (entry) =>
      isRecord(entry) &&
      typeof entry.oid === "string" &&
      typeof entry.shortOid === "string" &&
      typeof entry.message === "string" &&
      typeof entry.author === "string" &&
      typeof entry.timestamp === "number",
  );
}

export async function readCachedRepoSummary(
  ctx: ArtifactsCacheContext | undefined,
  repoName: string,
  commitOid: string,
): Promise<RepoSummaryRecord | null> {
  if (!ctx || !isValidCommitOid(commitOid)) return null;
  if (ctx.sql) {
    const sqlHit = readRepoSummaryFromSql(ctx.sql, repoName, commitOid);
    if (sqlHit) return sqlHit;
  }
  const edgeHit = await readCachedJson(
    ctx.edgeCache,
    buildRepoSummaryCacheUrl(repoName, commitOid, ctx.cacheOrigin),
    isRepoSummaryRecord,
  );
  if (edgeHit && ctx.sql) {
    writeRepoSummaryToSql(ctx.sql, repoName, commitOid, edgeHit, Date.now());
  }
  return edgeHit;
}

export function writeCachedRepoSummary(
  ctx: ArtifactsCacheContext | undefined,
  repoName: string,
  commitOid: string,
  summary: RepoSummaryRecord,
): void {
  if (!ctx || !isValidCommitOid(commitOid)) return;
  if (ctx.sql) {
    writeRepoSummaryToSql(ctx.sql, repoName, commitOid, summary, Date.now());
  }
  scheduleEdgePut(
    ctx.edgeCache,
    ctx.waitUntil,
    buildRepoSummaryCacheUrl(repoName, commitOid, ctx.cacheOrigin),
    summary,
  );
}

export async function readCachedSkillsList(
  ctx: ArtifactsCacheContext | undefined,
  repoName: string,
  commitOid: string,
): Promise<SkillsListResult | null> {
  if (!ctx || !isValidCommitOid(commitOid)) return null;
  return readCachedJson(
    ctx.edgeCache,
    buildSkillsListCacheUrl(repoName, commitOid, ctx.cacheOrigin),
    isSkillsListPayload,
  );
}

export function writeCachedSkillsList(
  ctx: ArtifactsCacheContext | undefined,
  repoName: string,
  commitOid: string,
  result: SkillsListResult,
): void {
  if (!ctx || !isValidCommitOid(commitOid)) return;
  scheduleEdgePut(
    ctx.edgeCache,
    ctx.waitUntil,
    buildSkillsListCacheUrl(repoName, commitOid, ctx.cacheOrigin),
    result,
  );
}

export async function readCachedWorkspaceTree(
  ctx: ArtifactsCacheContext | undefined,
  repoName: string,
  commitOid: string,
): Promise<WorkspaceTreeResult | null> {
  if (!ctx || !isValidCommitOid(commitOid)) return null;
  return readCachedJson(
    ctx.edgeCache,
    buildWorkspaceTreeCacheUrl(repoName, commitOid, ctx.cacheOrigin),
    isWorkspaceTreePayload,
  );
}

export function writeCachedWorkspaceTree(
  ctx: ArtifactsCacheContext | undefined,
  repoName: string,
  commitOid: string,
  result: WorkspaceTreeResult,
): void {
  if (!ctx || !isValidCommitOid(commitOid)) return;
  scheduleEdgePut(
    ctx.edgeCache,
    ctx.waitUntil,
    buildWorkspaceTreeCacheUrl(repoName, commitOid, ctx.cacheOrigin),
    result,
  );
}

export async function readCachedRepoFileHistory(
  ctx: ArtifactsCacheContext | undefined,
  repoName: string,
  commitOid: string,
  relPath: string,
): Promise<RepoFileHistoryResult | null> {
  if (!ctx || !isValidCommitOid(commitOid)) return null;
  return readCachedJson(
    ctx.edgeCache,
    buildRepoFileHistoryCacheUrl(repoName, commitOid, relPath, ctx.cacheOrigin),
    isRepoFileHistoryPayload,
  );
}

export function writeCachedRepoFileHistory(
  ctx: ArtifactsCacheContext | undefined,
  repoName: string,
  commitOid: string,
  relPath: string,
  result: RepoFileHistoryResult,
): void {
  if (!ctx || !isValidCommitOid(commitOid)) return;
  scheduleEdgePut(
    ctx.edgeCache,
    ctx.waitUntil,
    buildRepoFileHistoryCacheUrl(repoName, commitOid, relPath, ctx.cacheOrigin),
    result,
  );
}

export async function readCachedRepoFile(
  ctx: ArtifactsCacheContext | undefined,
  repoName: string,
  commitOid: string,
  relPath: string,
): Promise<RepoFileReadResult | null> {
  if (!ctx || !isValidCommitOid(commitOid)) return null;
  return readCachedJson(
    ctx.edgeCache,
    buildRepoFileCacheUrl(repoName, commitOid, relPath, ctx.cacheOrigin),
    isRepoFileReadPayload,
  );
}

export function writeCachedRepoFile(
  ctx: ArtifactsCacheContext | undefined,
  repoName: string,
  commitOid: string,
  relPath: string,
  result: RepoFileReadResult,
): void {
  if (!ctx || !isValidCommitOid(commitOid)) return;
  if (result.size > MAX_PREWARM_FILE_BYTES) return;
  scheduleEdgePut(
    ctx.edgeCache,
    ctx.waitUntil,
    buildRepoFileCacheUrl(repoName, commitOid, relPath, ctx.cacheOrigin),
    result,
  );
}

export function prewarmCachedRepoFiles(
  ctx: ArtifactsCacheContext | undefined,
  repoName: string,
  commitOid: string,
  files: readonly RepoFileReadResult[],
): void {
  if (!ctx?.edgeCache || !isValidCommitOid(commitOid) || files.length === 0) return;
  let count = 0;
  for (const file of files) {
    if (count >= MAX_PREWARM_FILES) break;
    if (file.size > MAX_PREWARM_FILE_BYTES) continue;
    writeCachedRepoFile(ctx, repoName, commitOid, file.path, file);
    count++;
  }
}

/**
 * Per-DO in-memory cache of short-lived read-only Artifacts tokens.
 * Tokens are never persisted to SQLite or Workers Cache API.
 */
export class RepoReadTokenCache {
  private readonly entries = new Map<string, CachedReadToken>();
  private readonly inflight = new Map<string, Promise<CachedReadToken>>();
  private readonly generations = new Map<string, number>();

  async getOrMint(
    repoName: string,
    mint: () => Promise<{ readonly remote: string; readonly token: string; readonly expiresAt: string }>,
    nowMs = Date.now(),
  ): Promise<CachedReadToken> {
    const existing = this.entries.get(repoName);
    if (existing && existing.expiresAtMs - TOKEN_REFRESH_LEAD_MS > nowMs) {
      return existing;
    }
    const pending = this.inflight.get(repoName);
    if (pending) {
      return pending;
    }
    const capturedGen = this.generations.get(repoName) ?? 0;
    const op = mint()
      .then((minted): CachedReadToken => {
        const parsedExp = Date.parse(minted.expiresAt);
        const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : nowMs + 10 * 60_000;
        const entry: CachedReadToken = {
          remote: minted.remote,
          token: minted.token,
          expiresAtMs,
        };
        if ((this.generations.get(repoName) ?? 0) === capturedGen) {
          this.entries.set(repoName, entry);
        }
        return entry;
      })
      .finally(() => {
        if (this.inflight.get(repoName) === op) {
          this.inflight.delete(repoName);
        }
      });
    this.inflight.set(repoName, op);
    return op;
  }

  invalidate(repoName: string): void {
    this.generations.set(repoName, (this.generations.get(repoName) ?? 0) + 1);
    this.entries.delete(repoName);
    this.inflight.delete(repoName);
  }

  clear(): void {
    const allKeys = new Set<string>([
      ...this.entries.keys(),
      ...this.inflight.keys(),
      ...this.generations.keys(),
    ]);
    for (const key of allKeys) {
      this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    }
    this.entries.clear();
    this.inflight.clear();
  }
}

const doTokenCaches = new WeakMap<object, RepoReadTokenCache>();

export function getDoReadTokenCache(owner: object): RepoReadTokenCache {
  let existing = doTokenCaches.get(owner);
  if (!existing) {
    existing = new RepoReadTokenCache();
    doTokenCaches.set(owner, existing);
  }
  return existing;
}

export function buildDoArtifactsCacheContext(
  ctx: DurableObjectState,
  cacheOrigin?: string,
): ArtifactsCacheContext {
  return {
    edgeCache: resolveWorkersDefaultCache(),
    ...(cacheOrigin ? { cacheOrigin } : {}),
    waitUntil: (promise) => ctx.waitUntil(promise),
    readTokens: getDoReadTokenCache(ctx),
    sql: ctx.storage.sql,
  };
}

interface RepoSummarySqlRow {
  head_oid: string;
  last_commit_json: string | null;
  file_count: number;
  [key: string]: SqlStorageValue;
}

export function readRepoSummaryFromSql(
  sql: SqlStorage,
  repoName: string,
  headOid: string,
): RepoSummaryRecord | null {
  try {
    const row = sql
      .exec<RepoSummarySqlRow>(
        "SELECT head_oid, last_commit_json, file_count FROM repo_summaries WHERE repo_name = ?",
        repoName,
      )
      .toArray()[0];
    if (!row || row.head_oid.toLowerCase() !== headOid.toLowerCase()) return null;
    let lastCommit: WorkspaceLastCommit | null = null;
    if (row.last_commit_json) {
      const parsed: unknown = JSON.parse(row.last_commit_json);
      if (
        isRecord(parsed) &&
        typeof parsed.oid === "string" &&
        typeof parsed.message === "string" &&
        typeof parsed.timestamp === "number"
      ) {
        lastCommit = {
          oid: parsed.oid,
          message: parsed.message,
          timestamp: parsed.timestamp,
        };
      }
    }
    return {
      lastCommit,
      fileCount: row.file_count,
    };
  } catch {
    return null;
  }
}

export function writeRepoSummaryToSql(
  sql: SqlStorage,
  repoName: string,
  headOid: string,
  summary: RepoSummaryRecord,
  nowMs: number,
): void {
  try {
    sql.exec(
      `INSERT INTO repo_summaries (repo_name, head_oid, last_commit_json, file_count, updated_at_ms)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(repo_name) DO UPDATE SET
         head_oid = excluded.head_oid,
         last_commit_json = excluded.last_commit_json,
         file_count = excluded.file_count,
         updated_at_ms = excluded.updated_at_ms`,
      repoName,
      headOid.toLowerCase(),
      summary.lastCommit ? JSON.stringify(summary.lastCommit) : null,
      summary.fileCount,
      nowMs,
    );
  } catch {
    // Best-effort cache write; never fail reads/writes.
  }
}

export function deleteRepoSummaryFromSql(sql: SqlStorage, repoName: string): void {
  try {
    sql.exec("DELETE FROM repo_summaries WHERE repo_name = ?", repoName);
  } catch {
    // Best-effort cleanup.
  }
}
