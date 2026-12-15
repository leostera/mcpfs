import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { mintRepoToken } from "../artifacts-sync.js";
import {
  countRepoFilesNative,
  hasListRefs,
  hasReadTreeAtPath,
  listRepoBranchesNative,
  readRepoTreeRecursiveNative,
  walkRepoTreeViaReadTreeFallback,
} from "../projection/artifacts-native.js";
import {
  isValidCommitOid,
  prewarmCachedRepoFiles,
  readCachedRepoFile,
  readCachedRepoFileHistory,
  readCachedRepoSummary,
  readCachedSkillsList,
  readCachedWorkspaceTree,
  writeCachedRepoFile,
  writeCachedRepoFileHistory,
  writeCachedRepoSummary,
  writeCachedSkillsList,
  writeCachedWorkspaceTree,
  type ArtifactsCacheContext,
  type RepoSummaryRecord,
} from "../projection/artifacts-cache.js";
import { parseExternalGitSource } from "../projection/git-import.js";
import {
  completeGitHubOAuth,
  disconnectGitHub,
  getGitHubConnectionStatus,
  inspectGitHubRepo,
  listConnectedGitHubRepos,
  readConnectedGitHubAccessToken,
  startGitHubOAuth,
} from "./git/github.js";
import {
  completeGitLabOAuth,
  disconnectGitLab,
  getGitLabConnectionStatus,
  inspectGitLabRepo,
  listConnectedGitLabRepos,
  readConnectedGitLabAccessToken,
  startGitLabOAuth,
} from "./git/gitlab.js";
import {
  exportWorkspaceRepo,
  importSkillFromGit,
  importWorkspaceFromGit,
} from "./git/repo-git-ops.js";
import { MemoryFS } from "../projection/memory-fs.js";
import type { AsyncMutex } from "../sync-lock.js";
import {
  HttpError,
  isRecord,
  normalizeRepoRelativePath,
  parseWorkspaceBranchName,
  parseWorkspaceName,
  type McpfsDurableEnv,
  type RepoCommitEntry,
  type RepoDeletePrecondition,
  type RepoFileAction,
  type RepoFileActionResult,
  type RepoFileDeleteResult,
  type RepoFileEntry,
  type RepoFileHistoryResult,
  type RepoFileReadResult,
  type RepoFileWriteInput,
  type RepoFileWriteResult,
  type RepoWritePrecondition,
  type SkillSummary,
  type SkillsListResult,
  type WorkspaceLastCommit,
  type WorkspaceRepoInfo,
  type WorkspaceTreeResult,
} from "../types.js";
import { collectStoredAccountSecretPatterns } from "./oauth-flow.js";
import { ensureAccountCoreRepos, type CoreReposStorageLike } from "./repos.js";
import { ensureAccountMetaRow, type WorkspaceRow } from "./store.js";
import { parseYamlFrontmatter } from "./mcp/yaml-frontmatter.js";

export { normalizeRepoRelativePath };

const MAX_TEXT_FILE_BYTES = 512 * 1024;
const MAX_BINARY_WRITE_BYTES = 1024 * 1024;
const MAX_BINARY_READ_BYTES = 16 * 1024 * 1024;
const MAX_COMMIT_LOG = 25;
const MAX_PUSH_ATTEMPTS = 6;

const GIT_AUTHOR = {
  name: "mcpfs",
  email: "mcpfs@cloudflare.local",
};

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lossyDecoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

function decodeWriteBytes(input: RepoFileWriteInput): { readonly bytes: Uint8Array; readonly scanText: string } {
  if (input.blobBase64 !== undefined) {
    const cleaned = input.blobBase64.replace(/\s+/g, "");
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(cleaned)) {
      throw new HttpError(400, "Field 'blob' must be valid base64", undefined, "invalid_blob");
    }
    let bin: string;
    try {
      bin = atob(cleaned);
    } catch {
      throw new HttpError(400, "Field 'blob' must be valid base64", undefined, "invalid_blob");
    }
    if (bin.length > MAX_BINARY_WRITE_BYTES) {
      throw new HttpError(
        400,
        `Binary file exceeds maximum write size of ${MAX_BINARY_WRITE_BYTES} bytes`,
        undefined,
        "file_too_large",
      );
    }
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return { bytes, scanText: lossyDecoder.decode(bytes) };
  }

  const bytes = encoder.encode(input.content);
  if (bytes.byteLength > MAX_TEXT_FILE_BYTES) {
    throw new HttpError(
      400,
      `File exceeds maximum size of ${MAX_TEXT_FILE_BYTES} bytes`,
      undefined,
      "file_too_large",
    );
  }
  return { bytes, scanText: input.content };
}

function hasPathHierarchyConflict(allFiles: readonly string[], relPath: string): string | null {
  const dirPrefix = `${relPath}/`;
  if (allFiles.some((p) => p.startsWith(dirPrefix))) {
    return `Target "${relPath}" is a directory`;
  }
  const parts = relPath.split("/");
  for (let i = 1; i < parts.length; i++) {
    const ancestor = parts.slice(0, i).join("/");
    if (allFiles.includes(ancestor)) {
      return `Ancestor "${ancestor}" is a regular file`;
    }
  }
  return null;
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  const arr = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < arr.length; i++) {
    hex += (arr[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

function encodeBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.byteLength));
    let part = "";
    for (let j = 0; j < chunk.length; j++) {
      part += String.fromCharCode(chunk[j] ?? 0);
    }
    binary += part;
  }
  return btoa(binary);
}

async function readBinaryFile(fs: MemoryFS, filepath: string): Promise<Uint8Array> {
  const raw = await fs.readFile(filepath);
  return typeof raw === "string" ? encoder.encode(raw) : raw;
}

interface SecretPatternRule {
  readonly id: string;
  readonly label: string;
  readonly regex: RegExp;
}

const BUILTIN_SECRET_RULES: readonly SecretPatternRule[] = [
  {
    id: "private_key",
    label: "PEM private key",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    id: "github_token",
    label: "GitHub access token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
  },
  {
    id: "aws_access_key",
    label: "AWS access key ID",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    id: "api_secret_key",
    label: "API secret key (sk-*)",
    regex: /\bsk-(?:proj-|ant-api\d+-|live_|test_)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    id: "slack_token",
    label: "Slack token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    id: "google_api_key",
    label: "Google API key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    id: "mcpfs_token",
    label: "mcpfs authentication token",
    regex: /\bmcpfs_(?:tok|code|ho|flow)_[A-Za-z0-9._-]{12,}\b/,
  },
  {
    id: "bearer_jwt",
    label: "Bearer JWT token",
    regex: /\bBearer\s+eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/i,
  },
  {
    id: "env_secret_assignment",
    label: "hardcoded secret assignment",
    regex:
      /(?:^|\n)\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|CLIENT_SECRET|AUTH_TOKEN|DATABASE_PASSWORD)\s*=\s*['"]?[A-Za-z0-9/+_.-]{16,}['"]?/,
  },
];

/**
 * Pre-commit secret scanner for user-authored skills and workspace files.
 * Rejects BOTH known secret token formats AND any credential already stored
 * on the account's MCP servers before anything is committed to Artifacts.
 */
export function assertNoSecretsInRepoContent(
  relPath: string,
  content: string,
  accountSecretPatterns: readonly string[],
): void {
  for (const stored of accountSecretPatterns) {
    if (stored.length >= 8 && content.includes(stored)) {
      throw new HttpError(
        400,
        `Secret scan blocked commit to "${relPath}": content contains a stored account credential. Keep credentials in MCP server settings.`,
        undefined,
        "secret_detected",
        { rule: "stored_account_secret", path: relPath },
      );
    }
  }

  for (const rule of BUILTIN_SECRET_RULES) {
    if (rule.regex.test(content)) {
      throw new HttpError(
        400,
        `Secret scan blocked commit to "${relPath}": detected ${rule.label}. Remove secrets before saving.`,
        undefined,
        "secret_detected",
        { rule: rule.id, label: rule.label, path: relPath },
      );
    }
  }
}

export interface ParsedSkillMeta {
  readonly name: string | null;
  readonly description: string | null;
  readonly tags: readonly string[];
}

export function parseSkillFrontmatter(markdown: string): ParsedSkillMeta {
  let name: string | null = null;
  let description: string | null = null;
  const tags: string[] = [];
  let body = markdown;

  const normalized = markdown.replace(/\r\n/g, "\n");
  if (normalized.startsWith("---\n")) {
    const closeIdx = normalized.indexOf("\n---", 4);
    if (closeIdx !== -1) {
      const fmBlock = normalized.slice(4, closeIdx);
      body = normalized.slice(closeIdx + 4).replace(/^\n+/, "");
      let inTagsList = false;
      for (const rawLine of fmBlock.split("\n")) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        if (inTagsList && trimmed.startsWith("- ")) {
          const tag = stripYamlQuotes(trimmed.slice(2).trim());
          if (tag) tags.push(tag);
          continue;
        }
        inTagsList = false;
        const colonIdx = trimmed.indexOf(":");
        if (colonIdx === -1) continue;
        const key = trimmed.slice(0, colonIdx).trim().toLowerCase();
        const val = trimmed.slice(colonIdx + 1).trim();
        if (key === "name" && val) {
          name = stripYamlQuotes(val);
        } else if (key === "description" && val && val !== "|" && val !== ">") {
          description = stripYamlQuotes(val);
        } else if (key === "tags") {
          if (val.startsWith("[") && val.endsWith("]")) {
            for (const part of val.slice(1, -1).split(",")) {
              const cleaned = stripYamlQuotes(part.trim());
              if (cleaned) tags.push(cleaned);
            }
          } else if (!val) {
            inTagsList = true;
          }
        }
      }
    }
  }

  if (!name) {
    const heading = body.match(/^#\s+(.+)$/m);
    if (heading?.[1]) {
      name = heading[1].trim();
    }
  }
  if (!description) {
    for (const line of body.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#") || t.startsWith("```") || t.startsWith("---")) continue;
      description = t.length > 200 ? `${t.slice(0, 197)}...` : t;
      break;
    }
  }

  return { name, description, tags };
}

function stripYamlQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1).trim();
  }
  return value;
}

function isBinaryBytes(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return true;
  }
  try {
    strictDecoder.decode(bytes);
    return false;
  } catch {
    return true;
  }
}

function formatGitError(err: unknown): string {
  const base = err instanceof Error ? err.message : String(err);
  const code = isRecord(err) && typeof err.code === "string" && err.code ? `${err.code}: ` : "";
  if (isRecord(err) && isRecord(err.data) && Array.isArray(err.data.errors)) {
    const inner = err.data.errors.map((e) => String(e)).join("; ");
    return `${code}${base} [${inner}]`;
  }
  return `${code}${base}`;
}

function isNonFastForwardError(err: unknown): boolean {
  if (
    isRecord(err) &&
    (err.code === "PushRejectedError" || err.code === "UpdateBranchError")
  ) {
    return true;
  }
  const msg = formatGitError(err);
  return /PushRejectedError|UpdateBranchError|non-fast-forward|fetch first|rejected|cannot lock ref|not-fast-forward|incorrect old value|one or more branches were not updated/i.test(
    msg,
  );
}

function isAuthHttpError(err: unknown): boolean {
  if (isRecord(err) && isRecord(err.data)) {
    const sc = err.data.statusCode;
    if (sc === 401 || sc === 403) return true;
  }
  const msg = formatGitError(err);
  return /\b(?:401|403)\b|unauthorized|forbidden|authentication/i.test(msg);
}

interface ResolvedRepoHead {
  readonly remote: string;
  readonly auth: () => { username: string; password: string };
  readonly headOid: string | null;
  readonly branch: string;
  readonly branches: readonly string[];
  readonly fromCache: boolean;
}

function sortBranchNames(branches: Iterable<string>): string[] {
  const unique = Array.from(new Set(branches));
  unique.sort((a, b) => {
    if (a === "main") return -1;
    if (b === "main") return 1;
    return a.localeCompare(b);
  });
  return unique;
}

async function resolveReadAccess(
  artifacts: Artifacts,
  repoName: string,
  cache?: ArtifactsCacheContext,
): Promise<{ readonly remote: string; readonly token: string; readonly fromCache: boolean }> {
  if (cache?.readTokens) {
    const entry = await cache.readTokens.getOrMint(repoName, () =>
      mintRepoToken(artifacts, repoName, "read", 3600),
    );
    return { remote: entry.remote, token: entry.token, fromCache: true };
  }
  const minted = await mintRepoToken(artifacts, repoName, "read", 600);
  return { remote: minted.remote, token: minted.token, fromCache: false };
}

async function fetchDefaultHeadRef(
  remote: string,
  auth: () => { username: string; password: string },
  requestedBranch?: string,
): Promise<{
  readonly headOid: string | null;
  readonly branch: string;
  readonly branches: readonly string[];
}> {
  const refs = await git.listServerRefs({
    http,
    url: remote,
    symrefs: true,
    onAuth: auth,
  });
  const branchEntries = refs.filter((r) => r.ref.startsWith("refs/heads/") && Boolean(r.oid));
  const branches = sortBranchNames(branchEntries.map((r) => r.ref.slice("refs/heads/".length)));

  if (requestedBranch) {
    const normalized = parseWorkspaceBranchName(requestedBranch);
    const matched = branchEntries.find((r) => r.ref === `refs/heads/${normalized}`);
    if (matched?.oid) {
      return { headOid: matched.oid, branch: normalized, branches };
    }
    if (branches.length === 0 && normalized === "main") {
      return { headOid: null, branch: "main", branches: ["main"] };
    }
    throw new HttpError(404, `Branch "${normalized}" not found`, undefined, "branch_not_found");
  }

  const mainRef = branchEntries.find((r) => r.ref === "refs/heads/main");
  if (mainRef?.oid) {
    return { headOid: mainRef.oid, branch: "main", branches };
  }
  const headSym = refs.find((r) => r.ref === "HEAD");
  if (headSym?.target?.startsWith("refs/heads/")) {
    const targetBranch = headSym.target.slice("refs/heads/".length);
    const targetRef = branchEntries.find((r) => r.ref === headSym.target);
    if (targetRef?.oid) {
      return { headOid: targetRef.oid, branch: targetBranch, branches };
    }
    if (headSym.oid) {
      return {
        headOid: headSym.oid,
        branch: targetBranch,
        branches: branches.length > 0 ? branches : [targetBranch],
      };
    }
  }
  const firstBranch = branchEntries[0];
  if (firstBranch?.oid) {
    return {
      headOid: firstBranch.oid,
      branch: firstBranch.ref.slice("refs/heads/".length),
      branches,
    };
  }
  return { headOid: null, branch: "main", branches: ["main"] };
}

async function resolveReadHead(
  artifacts: Artifacts,
  repoName: string,
  cache?: ArtifactsCacheContext,
  requestedBranch?: string,
): Promise<ResolvedRepoHead> {
  const access = await resolveReadAccess(artifacts, repoName, cache);
  const auth = () => ({ username: "x", password: access.token });
  try {
    const { headOid, branch, branches } = await fetchDefaultHeadRef(
      access.remote,
      auth,
      requestedBranch,
    );
    return { remote: access.remote, auth, headOid, branch, branches, fromCache: access.fromCache };
  } catch (err) {
    if (access.fromCache && cache?.readTokens && isAuthHttpError(err)) {
      cache.readTokens.invalidate(repoName);
      const fresh = await resolveReadAccess(artifacts, repoName, cache);
      const freshAuth = () => ({ username: "x", password: fresh.token });
      const { headOid, branch, branches } = await fetchDefaultHeadRef(
        fresh.remote,
        freshAuth,
        requestedBranch,
      );
      return { remote: fresh.remote, auth: freshAuth, headOid, branch, branches, fromCache: false };
    }
    throw err;
  }
}

async function listWorkspaceBranchNamesBestEffort(
  artifacts: Artifacts,
  repoName: string,
  fallbackBranch: string,
  cache?: ArtifactsCacheContext,
): Promise<readonly string[]> {
  try {
    const resolved = await resolveReadHead(artifacts, repoName, cache);
    if (resolved.branches.length > 0) {
      return resolved.branches;
    }
  } catch {
    // Fall back to the active branch when smart-HTTP ref listing isn't available.
  }
  return [fallbackBranch];
}

async function cloneFromResolvedHead(params: {
  readonly resolved: ResolvedRepoHead;
  readonly depth?: number;
  readonly artifacts?: Artifacts;
  readonly repoName?: string;
  readonly cache?: ArtifactsCacheContext;
}): Promise<{
  readonly fs: MemoryFS;
  readonly dir: string;
  readonly headCommit: string | null;
}> {
  const runClone = async (resolved: ResolvedRepoHead) => {
    const fs = new MemoryFS();
    const dir = "/repo";
    if (!resolved.headOid) {
      await git.init({ fs, dir, defaultBranch: resolved.branch || "main" });
      return { fs, dir, headCommit: null };
    }
    await git.clone({
      fs,
      http,
      dir,
      url: resolved.remote,
      ref: resolved.branch || "main",
      singleBranch: true,
      ...(params.depth !== undefined ? { depth: params.depth } : {}),
      onAuth: resolved.auth,
    });
    const headCommit = await git.resolveRef({ fs, dir, ref: "HEAD" });
    return { fs, dir, headCommit };
  };

  try {
    return await runClone(params.resolved);
  } catch (err) {
    if (
      params.cache?.readTokens &&
      params.artifacts &&
      params.repoName &&
      isAuthHttpError(err)
    ) {
      params.cache.readTokens.invalidate(params.repoName);
      const fresh = await resolveReadHead(
        params.artifacts,
        params.repoName,
        params.cache,
        params.resolved.branch,
      );
      return runClone(fresh);
    }
    throw err;
  }
}

async function cloneMainIntoMemory(params: {
  artifacts: Artifacts;
  repoName: string;
  scope: "read" | "write";
  branch?: string;
  depth?: number;
}): Promise<{
  fs: MemoryFS;
  dir: string;
  remote: string;
  branch: string;
  auth: () => { username: string; password: string };
  headCommit: string | null;
}> {
  const attemptClone = async () => {
    const minted = await mintRepoToken(params.artifacts, params.repoName, params.scope, 600);
    const auth = () => ({ username: "x", password: minted.token });
    const fs = new MemoryFS();
    const dir = "/repo";

    const { headOid, branch } = await fetchDefaultHeadRef(minted.remote, auth, params.branch);
    if (!headOid) {
      await git.init({ fs, dir, defaultBranch: branch || "main" });
      return { fs, dir, remote: minted.remote, branch: branch || "main", auth, headCommit: null };
    }

    await git.clone({
      fs,
      http,
      dir,
      url: minted.remote,
      ref: branch || "main",
      singleBranch: true,
      ...(params.depth !== undefined ? { depth: params.depth } : {}),
      onAuth: auth,
    });
    const headCommit = await git.resolveRef({ fs, dir, ref: "HEAD" });
    return { fs, dir, remote: minted.remote, branch: branch || "main", auth, headCommit };
  };

  try {
    return await attemptClone();
  } catch (err) {
    if (isAuthHttpError(err)) {
      return attemptClone();
    }
    throw err;
  }
}

function countNonPlaceholderFiles(fs: MemoryFS, dir: string): number {
  return fs.listWorkingFiles(dir).filter((relPath) => relPath !== ".gitkeep").length;
}

async function tryReadWorkspaceRepoSummaryNative(params: {
  readonly artifacts: Artifacts;
  readonly repoName: string;
  readonly cache?: ArtifactsCacheContext;
}): Promise<RepoSummaryRecord | null> {
  let repo: ArtifactsRepo | null = null;
  try {
    repo = await params.artifacts.get(params.repoName);
    if (typeof repo.log !== "function" || !hasReadTreeAtPath(repo)) {
      return null;
    }
    const commits = await repo.log({ limit: 1 });
    const head = commits[0];
    if (!head) {
      return { lastCommit: null, fileCount: 0 };
    }
    const cached = await readCachedRepoSummary(params.cache, params.repoName, head.hash);
    if (cached) return cached;

    const fileCount = await countRepoFilesNative(repo, {
      ref: head.hash,
      fallbackTreeHash: head.treeHash,
      maxFiles: MAX_NATIVE_TREE_FILES,
    });
    const summary: RepoSummaryRecord = {
      lastCommit: {
        oid: head.hash,
        message: head.message.trim(),
        timestamp: head.committedAt * 1000,
      },
      fileCount,
    };
    writeCachedRepoSummary(params.cache, params.repoName, head.hash, summary);
    return summary;
  } catch {
    return null;
  } finally {
    try {
      repo?.[Symbol.dispose]?.();
    } catch {
      // ignore dispose errors
    }
  }
}

async function readWorkspaceRepoSummaryCached(params: {
  readonly ws: WorkspaceRepoInfo;
  readonly artifacts?: Artifacts;
  readonly cache?: ArtifactsCacheContext;
}): Promise<RepoSummaryRecord> {
  try {
    if (params.artifacts) {
      const nativeSummary = await tryReadWorkspaceRepoSummaryNative({
        artifacts: params.artifacts,
        repoName: params.ws.repo,
        ...(params.cache ? { cache: params.cache } : {}),
      });
      if (nativeSummary) return nativeSummary;
    }

    let resolved: ResolvedRepoHead;
    if (params.ws.token) {
      const auth = () => ({ username: "x", password: params.ws.token });
      const { headOid, branch, branches } = await fetchDefaultHeadRef(params.ws.remote, auth);
      resolved = { remote: params.ws.remote, auth, headOid, branch, branches, fromCache: false };
    } else if (params.artifacts) {
      resolved = await resolveReadHead(params.artifacts, params.ws.repo, params.cache);
    } else {
      return { lastCommit: null, fileCount: 0 };
    }

    if (!resolved.headOid) {
      return { lastCommit: null, fileCount: 0 };
    }

    const cached = await readCachedRepoSummary(params.cache, params.ws.repo, resolved.headOid);
    if (cached) {
      return cached;
    }

    const { fs, dir, headCommit } = await cloneFromResolvedHead({
      resolved,
      depth: 1,
      ...(params.artifacts ? { artifacts: params.artifacts } : {}),
      repoName: params.ws.repo,
      ...(params.cache ? { cache: params.cache } : {}),
    });
    const headEntries = await git.log({ fs, dir, ref: "HEAD", depth: 1 });
    const head = headEntries[0];
    const lastCommit: WorkspaceLastCommit | null = head
      ? {
          oid: head.oid,
          message: head.commit.message.trim(),
          timestamp: head.commit.author.timestamp * 1000,
        }
      : null;
    const summary: RepoSummaryRecord = {
      lastCommit,
      fileCount: countNonPlaceholderFiles(fs, dir),
    };
    const commitToCache = headCommit ?? resolved.headOid;
    writeCachedRepoSummary(params.cache, params.ws.repo, commitToCache, summary);
    return summary;
  } catch {
    return { lastCommit: null, fileCount: 0 };
  }
}

const WORKSPACE_SUMMARY_CONCURRENCY = 4;

export async function enrichWorkspacesWithSummaries(
  workspaces: readonly WorkspaceRepoInfo[],
  options?: {
    readonly artifacts?: Artifacts;
    readonly cache?: ArtifactsCacheContext;
  },
): Promise<WorkspaceRepoInfo[]> {
  if (workspaces.length === 0) return [];
  const results: WorkspaceRepoInfo[] = new Array(workspaces.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    const idx = cursor++;
    if (idx >= workspaces.length) return;
    const ws = workspaces[idx];
    if (ws) {
      const summary = await readWorkspaceRepoSummaryCached({
        ws,
        ...(options?.artifacts ? { artifacts: options.artifacts } : {}),
        ...(options?.cache ? { cache: options.cache } : {}),
      });
      results[idx] = {
        ...ws,
        lastCommit: summary.lastCommit,
        fileCount: summary.fileCount,
      };
    }
    return runWorker();
  }

  const workerCount = Math.min(WORKSPACE_SUMMARY_CONCURRENCY, workspaces.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function readRecentCommits(
  fs: MemoryFS,
  dir: string,
  headCommit: string | null,
): Promise<RepoCommitEntry[]> {
  if (!headCommit) return [];
  const entries = await git.log({ fs, dir, ref: "HEAD", depth: MAX_COMMIT_LOG });
  return entries.map((entry) => ({
    oid: entry.oid,
    shortOid: entry.oid.slice(0, 7),
    message: entry.commit.message.trim(),
    author: entry.commit.author.name,
    timestamp: entry.commit.author.timestamp * 1000,
  }));
}

async function collectFileEntries(fs: MemoryFS, dir: string): Promise<RepoFileEntry[]> {
  const relPaths = fs.listWorkingFiles(dir);
  const entries = await Promise.all(
    relPaths.map(async (relPath): Promise<RepoFileEntry> => {
      const bytes = await readBinaryFile(fs, `${dir}/${relPath}`);
      const sha256 = await sha256HexBytes(bytes);
      return {
        path: relPath,
        size: bytes.byteLength,
        isBinary: isBinaryBytes(bytes),
        sha256,
      };
    }),
  );
  return entries;
}

async function extractSkillsFromCheckout(
  fs: MemoryFS,
  dir: string,
  files: readonly RepoFileEntry[],
): Promise<SkillSummary[]> {
  const skillEntries = files.filter(
    (f) => f.path === "SKILL.md" || f.path.endsWith("/SKILL.md"),
  );
  const summaries = await Promise.all(
    skillEntries.map(async (entry): Promise<SkillSummary> => {
      const slashIdx = entry.path.lastIndexOf("/");
      const skillDir = slashIdx === -1 ? "" : entry.path.slice(0, slashIdx);
      const fallbackName = skillDir ? (skillDir.split("/").pop() ?? skillDir) : "root";
      const bytes = await readBinaryFile(fs, `${dir}/${entry.path}`);
      const markdown = isBinaryBytes(bytes) ? "" : strictDecoder.decode(bytes);
      const parsed = parseSkillFrontmatter(markdown);
      const rawFrontmatter = markdown ? parseYamlFrontmatter(markdown) : null;
      const prefix = skillDir ? `${skillDir}/` : "";
      const relatedFiles = skillDir
        ? files.filter((f) => f.path.startsWith(prefix))
        : files.filter((f) => !f.path.includes("/"));
      return {
        id: skillDir || "root",
        name: parsed.name ?? fallbackName,
        description: parsed.description ?? "",
        entryPath: entry.path,
        dir: skillDir,
        tags: parsed.tags,
        files: relatedFiles,
        ...(rawFrontmatter ? { frontmatter: rawFrontmatter } : {}),
      };
    }),
  );
  return summaries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

async function buildRepoFileReadResult(params: {
  readonly relPath: string;
  readonly bytes: Uint8Array;
  readonly sha256?: string;
  readonly headCommit: string | null;
  readonly lastModified?: string;
}): Promise<RepoFileReadResult> {
  const sha256 = params.sha256 ?? (await sha256HexBytes(params.bytes));
  const binary = isBinaryBytes(params.bytes) || params.bytes.byteLength > MAX_TEXT_FILE_BYTES;
  const blobBase64 =
    binary && params.bytes.byteLength <= MAX_BINARY_READ_BYTES
      ? encodeBase64(params.bytes)
      : undefined;
  return {
    path: params.relPath,
    size: params.bytes.byteLength,
    isBinary: binary,
    content: binary ? null : strictDecoder.decode(params.bytes),
    ...(blobBase64 !== undefined ? { blobBase64 } : {}),
    sha256,
    ...(params.lastModified !== undefined ? { lastModified: params.lastModified } : {}),
    commit: params.headCommit,
  };
}

async function prewarmCheckoutFilesToCache(params: {
  readonly cache?: ArtifactsCacheContext;
  readonly repoName: string;
  readonly headCommit: string | null;
  readonly fs: MemoryFS;
  readonly dir: string;
  readonly files: readonly RepoFileEntry[];
  readonly lastModified?: string;
}): Promise<void> {
  if (!params.cache?.edgeCache || !params.headCommit) return;
  const headCommit = params.headCommit;
  const candidates = params.files
    .filter((entry) => entry.path !== ".gitkeep" && entry.size <= 256 * 1024)
    .slice(0, 64);
  const settled = await Promise.all(
    candidates.map(async (entry): Promise<RepoFileReadResult | null> => {
      try {
        const bytes = await readBinaryFile(params.fs, `${params.dir}/${entry.path}`);
        return await buildRepoFileReadResult({
          relPath: entry.path,
          bytes,
          sha256: entry.sha256,
          headCommit,
          ...(params.lastModified ? { lastModified: params.lastModified } : {}),
        });
      } catch {
        return null;
      }
    }),
  );
  const readResults = settled.filter((item): item is RepoFileReadResult => item !== null);
  prewarmCachedRepoFiles(params.cache, params.repoName, headCommit, readResults);
}

async function tryListSkillsRepoNative(
  artifacts: Artifacts,
  repoName: string,
  cache?: ArtifactsCacheContext,
): Promise<SkillsListResult | null> {
  let repo: ArtifactsRepo | null = null;
  try {
    repo = await artifacts.get(repoName);
    if (
      typeof repo.log !== "function" ||
      typeof repo.readFile !== "function" ||
      !hasReadTreeAtPath(repo)
    ) {
      return null;
    }
    const logEntries = await repo.log({ limit: MAX_COMMIT_LOG });
    const head = logEntries[0];
    if (!head) {
      return {
        repo: repoName,
        commit: null,
        skills: [],
        files: [],
        commits: [],
      };
    }

    const cached = await readCachedSkillsList(cache, repoName, head.hash);
    if (cached) return cached;

    const nativeTree = await readRepoTreeRecursiveNative(repo, {
      ref: head.hash,
      maxFiles: MAX_NATIVE_TREE_FILES,
    });
    if (!nativeTree || !nativeTree.exists) return null;

    const files: RepoFileEntry[] = nativeTree.entries
      .filter((entry) => entry.type === "blob" || entry.type === "exec")
      .slice(0, MAX_NATIVE_TREE_FILES)
      .map((entry) => ({
        path: entry.path,
        size: typeof entry.size === "number" ? entry.size : 0,
        isBinary: NATIVE_TREE_BINARY_EXT_RE.test(entry.name),
        sha256: entry.hash,
      }))
      .sort((a, b) => a.path.localeCompare(b.path));

    const skillEntries = files.filter(
      (f) => f.path === "SKILL.md" || f.path.endsWith("/SKILL.md"),
    );
    const activeRepo = repo;
    const skills: SkillSummary[] = (
      await Promise.all(
        skillEntries.map(async (entry): Promise<SkillSummary> => {
          const slashIdx = entry.path.lastIndexOf("/");
          const skillDir = slashIdx === -1 ? "" : entry.path.slice(0, slashIdx);
          const fallbackName = skillDir ? (skillDir.split("/").pop() ?? skillDir) : "root";
          const blob = await activeRepo.readFile({ ref: head.hash, path: entry.path });
          const bytes = blob ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array();
          const markdown = isBinaryBytes(bytes) ? "" : strictDecoder.decode(bytes);
          const parsed = parseSkillFrontmatter(markdown);
          const rawFrontmatter = markdown ? parseYamlFrontmatter(markdown) : null;
          const prefix = skillDir ? `${skillDir}/` : "";
          const relatedFiles = skillDir
            ? files.filter((f) => f.path.startsWith(prefix))
            : files.filter((f) => !f.path.includes("/"));
          return {
            id: skillDir || "root",
            name: parsed.name ?? fallbackName,
            description: parsed.description ?? "",
            entryPath: entry.path,
            dir: skillDir,
            tags: parsed.tags,
            files: relatedFiles,
            ...(rawFrontmatter ? { frontmatter: rawFrontmatter } : {}),
          };
        }),
      )
    ).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const commits: RepoCommitEntry[] = logEntries.map((c) => ({
      oid: c.hash,
      shortOid: c.hash.slice(0, 7),
      message: c.message.trim(),
      author: c.author.name,
      timestamp: c.committedAt * 1000,
    }));

    const result: SkillsListResult = {
      repo: repoName,
      commit: head.hash,
      skills,
      files,
      commits,
    };

    if (!nativeTree.treeHash || nativeTree.treeHash === head.treeHash) {
      writeCachedSkillsList(cache, repoName, head.hash, result);
    }
    return result;
  } catch {
    return null;
  } finally {
    try {
      repo?.[Symbol.dispose]?.();
    } catch {
      // ignore dispose errors
    }
  }
}

export async function listSkillsRepo(
  artifacts: Artifacts,
  repoName: string,
  cache?: ArtifactsCacheContext,
): Promise<SkillsListResult> {
  const nativeSkills = await tryListSkillsRepoNative(artifacts, repoName, cache);
  if (nativeSkills) return nativeSkills;

  const resolved = await resolveReadHead(artifacts, repoName, cache);
  if (resolved.headOid) {
    const cached = await readCachedSkillsList(cache, repoName, resolved.headOid);
    if (cached) return cached;
  }
  const { fs, dir, headCommit } = await cloneFromResolvedHead({
    resolved,
    depth: MAX_COMMIT_LOG,
    artifacts,
    repoName,
    ...(cache ? { cache } : {}),
  });
  const [files, commits] = await Promise.all([
    collectFileEntries(fs, dir),
    readRecentCommits(fs, dir, headCommit),
  ]);
  const skills = await extractSkillsFromCheckout(fs, dir, files);
  const result: SkillsListResult = {
    repo: repoName,
    commit: headCommit,
    skills,
    files,
    commits,
  };
  if (headCommit) {
    writeCachedSkillsList(cache, repoName, headCommit, result);
    const lastModified =
      commits[0]?.timestamp !== undefined ? new Date(commits[0].timestamp).toISOString() : undefined;
    await prewarmCheckoutFilesToCache({
      ...(cache ? { cache } : {}),
      repoName,
      headCommit,
      fs,
      dir,
      files,
      ...(lastModified ? { lastModified } : {}),
    });
  }
  return result;
}

const NATIVE_TREE_BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tar|tgz|wasm|ttf|otf|woff2?|mp3|mp4|mov|webm|exe|dll|so|dylib|a|o|bin|pyc|class|jar)$/i;
const MAX_NATIVE_TREE_DIRS = 2000;
const MAX_NATIVE_TREE_FILES = 20_000;

async function tryListWorkspaceTreeNative(
  artifacts: Artifacts,
  workspace: string,
  repoName: string,
  cache?: ArtifactsCacheContext,
  requestedBranch?: string,
): Promise<WorkspaceTreeResult | null> {
  let repo: ArtifactsRepo | null = null;
  try {
    repo = await artifacts.get(repoName);
    const canWalkTree = hasReadTreeAtPath(repo) || typeof repo.readTree === "function";
    if (typeof repo.log !== "function" || !canWalkTree) {
      return null;
    }

    const parsedRequestedBranch = requestedBranch
      ? parseWorkspaceBranchName(requestedBranch)
      : undefined;

    let defaultBranch: string;
    let activeBranch: string;
    let logEntries: Awaited<ReturnType<ArtifactsRepo["log"]>>;
    let branches: readonly string[];

    if (hasListRefs(repo)) {
      const [nativeLog, nativeRefs] = await Promise.all([
        repo.log({
          ...(parsedRequestedBranch ? { ref: parsedRequestedBranch } : {}),
          limit: MAX_COMMIT_LOG,
        }),
        listRepoBranchesNative(repo, "main"),
      ]);
      logEntries = nativeLog;
      if (nativeRefs) {
        defaultBranch = nativeRefs.defaultBranch;
        activeBranch = parsedRequestedBranch ?? defaultBranch;
        branches = nativeRefs.branches;
      } else {
        const info = typeof repo.info === "function" ? await repo.info().catch(() => null) : null;
        defaultBranch = info?.defaultBranch || "main";
        activeBranch = parsedRequestedBranch ?? defaultBranch;
        branches = await listWorkspaceBranchNamesBestEffort(artifacts, repoName, defaultBranch, cache);
      }
    } else {
      const info = typeof repo.info === "function" ? await repo.info().catch(() => null) : null;
      defaultBranch = info?.defaultBranch || "main";
      activeBranch = parsedRequestedBranch ?? defaultBranch;
      const ref = parsedRequestedBranch ?? info?.defaultBranch;
      const [legacyLog, legacyBranches] = await Promise.all([
        repo.log({ ...(ref ? { ref } : {}), limit: MAX_COMMIT_LOG }),
        listWorkspaceBranchNamesBestEffort(artifacts, repoName, defaultBranch, cache),
      ]);
      logEntries = legacyLog;
      branches = legacyBranches;
    }

    const head = logEntries[0];
    if (!head) {
      if (parsedRequestedBranch && !(branches.length <= 1 && activeBranch === defaultBranch)) {
        throw new HttpError(
          404,
          `Branch "${activeBranch}" not found`,
          undefined,
          "branch_not_found",
        );
      }
      return {
        workspace,
        repo: repoName,
        branch: activeBranch,
        branches,
        commit: null,
        files: [],
        commits: [],
      };
    }

    const cached = await readCachedWorkspaceTree(cache, repoName, head.hash);
    if (cached) {
      return {
        ...cached,
        branch: activeBranch,
        branches: branches.includes(activeBranch)
          ? branches
          : sortBranchNames([...branches, activeBranch]),
      };
    }

    const files: RepoFileEntry[] = [];
    let resolvedTreeHash: string | null = head.treeHash;
    const nativeTree = await readRepoTreeRecursiveNative(repo, {
      ref: head.hash,
      maxFiles: MAX_NATIVE_TREE_FILES,
    });

    if (nativeTree && nativeTree.exists) {
      resolvedTreeHash = nativeTree.treeHash;
      for (const entry of nativeTree.entries) {
        if (entry.type === "blob" || entry.type === "exec") {
          if (files.length >= MAX_NATIVE_TREE_FILES) break;
          files.push({
            path: entry.path,
            size: typeof entry.size === "number" ? entry.size : 0,
            isBinary: NATIVE_TREE_BINARY_EXT_RE.test(entry.name),
            sha256: entry.hash,
          });
        }
      }
    } else {
      const legacyFiles = await walkRepoTreeViaReadTreeFallback(repo, head.treeHash, {
        maxDirs: MAX_NATIVE_TREE_DIRS,
        maxFiles: MAX_NATIVE_TREE_FILES,
      });
      for (const entry of legacyFiles) {
        files.push({
          path: entry.path,
          size: entry.size,
          isBinary: NATIVE_TREE_BINARY_EXT_RE.test(entry.name),
          sha256: entry.hash,
        });
      }
    }

    files.sort((a, b) => a.path.localeCompare(b.path));
    const commits: RepoCommitEntry[] = logEntries.map((c) => ({
      oid: c.hash,
      shortOid: c.hash.slice(0, 7),
      message: c.message.trim(),
      author: c.author.name,
      timestamp: c.committedAt * 1000,
    }));

    const result: WorkspaceTreeResult = {
      workspace,
      repo: repoName,
      branch: activeBranch,
      branches: branches.includes(activeBranch)
        ? branches
        : sortBranchNames([...branches, activeBranch]),
      commit: head.hash,
      files,
      commits,
    };

    if (!resolvedTreeHash || resolvedTreeHash === head.treeHash) {
      writeCachedWorkspaceTree(cache, repoName, head.hash, result);
      const headEntry = commits[0];
      writeCachedRepoSummary(cache, repoName, head.hash, {
        lastCommit: headEntry
          ? { oid: headEntry.oid, message: headEntry.message, timestamp: headEntry.timestamp }
          : null,
        fileCount: files.filter((f) => f.path !== ".gitkeep").length,
      });
    }
    return result;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    return null;
  } finally {
    try {
      repo?.[Symbol.dispose]?.();
    } catch {
      // ignore dispose errors
    }
  }
}

async function tryReadRepoFileNative(params: {
  readonly artifacts: Artifacts;
  readonly repoName: string;
  readonly relPath: string;
  readonly branch?: string;
  readonly commitOid?: string;
  readonly cache?: ArtifactsCacheContext;
}): Promise<RepoFileReadResult | null> {
  let repo: ArtifactsRepo | null = null;
  try {
    repo = await params.artifacts.get(params.repoName);
    if (typeof repo.readFile !== "function" || typeof repo.log !== "function") {
      return null;
    }

    let headCommit: string;
    let lastModified: string | undefined;

    if (params.commitOid) {
      if (typeof repo.readCommit === "function") {
        const meta = await repo.readCommit(params.commitOid);
        if (!meta) {
          throw new HttpError(
            404,
            `Commit "${params.commitOid.slice(0, 7)}" not found`,
            undefined,
            "commit_not_found",
          );
        }
        lastModified = new Date(meta.committedAt * 1000).toISOString();
      }
      headCommit = params.commitOid;
    } else {
      const info = typeof repo.info === "function" ? await repo.info().catch(() => null) : null;
      const ref = params.branch
        ? parseWorkspaceBranchName(params.branch)
        : info?.defaultBranch;
      const commits = await repo.log({ ...(ref ? { ref } : {}), limit: 1 });
      const head = commits[0];
      if (!head) {
        if (params.branch) {
          throw new HttpError(404, `Branch "${ref}" not found`, undefined, "branch_not_found");
        }
        throw new HttpError(404, `File "${params.relPath}" not found`, undefined, "file_not_found");
      }
      headCommit = head.hash;
      lastModified = new Date(head.committedAt * 1000).toISOString();
      const cached = await readCachedRepoFile(params.cache, params.repoName, headCommit, params.relPath);
      if (cached) return cached;
    }

    const blob = await repo.readFile({ ref: headCommit, path: params.relPath });
    if (!blob) {
      throw new HttpError(
        404,
        params.commitOid
          ? `File "${params.relPath}" did not exist at commit ${params.commitOid.slice(0, 7)}`
          : `File "${params.relPath}" not found`,
        undefined,
        params.commitOid ? "file_not_found_at_commit" : "file_not_found",
      );
    }

    const bytes = new Uint8Array(await blob.arrayBuffer());
    const result = await buildRepoFileReadResult({
      relPath: params.relPath,
      bytes,
      headCommit,
      ...(lastModified ? { lastModified } : {}),
    });
    writeCachedRepoFile(params.cache, params.repoName, headCommit, params.relPath, result);
    return result;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    return null;
  } finally {
    try {
      repo?.[Symbol.dispose]?.();
    } catch {
      // ignore dispose errors
    }
  }
}

export async function listWorkspaceRepoTree(
  artifacts: Artifacts,
  workspace: string,
  repoName: string,
  cache?: ArtifactsCacheContext,
  requestedBranch?: string,
): Promise<WorkspaceTreeResult> {
  const normalizedBranch = requestedBranch ? parseWorkspaceBranchName(requestedBranch) : undefined;
  const nativeTree = await tryListWorkspaceTreeNative(
    artifacts,
    workspace,
    repoName,
    cache,
    normalizedBranch,
  );
  if (nativeTree) return nativeTree;

  const resolved = await resolveReadHead(artifacts, repoName, cache, normalizedBranch);
  if (resolved.headOid) {
    const cached = await readCachedWorkspaceTree(cache, repoName, resolved.headOid);
    if (cached) {
      return {
        ...cached,
        branch: resolved.branch,
        branches: resolved.branches,
      };
    }
  }
  const { fs, dir, headCommit } = await cloneFromResolvedHead({
    resolved,
    depth: MAX_COMMIT_LOG,
    artifacts,
    repoName,
    ...(cache ? { cache } : {}),
  });
  const [files, commits] = await Promise.all([
    collectFileEntries(fs, dir),
    readRecentCommits(fs, dir, headCommit),
  ]);
  const result: WorkspaceTreeResult = {
    workspace,
    repo: repoName,
    branch: resolved.branch,
    branches: resolved.branches,
    commit: headCommit,
    files,
    commits,
  };
  if (headCommit) {
    writeCachedWorkspaceTree(cache, repoName, headCommit, result);
    const headEntry = commits[0];
    writeCachedRepoSummary(cache, repoName, headCommit, {
      lastCommit: headEntry
        ? { oid: headEntry.oid, message: headEntry.message, timestamp: headEntry.timestamp }
        : null,
      fileCount: files.filter((f) => f.path !== ".gitkeep").length,
    });
    const lastModified =
      headEntry?.timestamp !== undefined ? new Date(headEntry.timestamp).toISOString() : undefined;
    await prewarmCheckoutFilesToCache({
      ...(cache ? { cache } : {}),
      repoName,
      headCommit,
      fs,
      dir,
      files,
      ...(lastModified ? { lastModified } : {}),
    });
  }
  return result;
}

async function readCommitAtOid(
  fs: MemoryFS,
  dir: string,
  oid: string,
): Promise<{ readonly timestampMs: number } | null> {
  try {
    const entry = await git.readCommit({ fs, dir, oid });
    return { timestampMs: entry.commit.author.timestamp * 1000 };
  } catch {
    return null;
  }
}

async function readArtifactsRepoFileAtCommit(
  artifacts: Artifacts,
  repoName: string,
  relPath: string,
  commitOid: string,
  cache?: ArtifactsCacheContext,
): Promise<RepoFileReadResult> {
  if (!isValidCommitOid(commitOid)) {
    throw new HttpError(400, "Invalid commit SHA for 'at'", undefined, "invalid_commit");
  }
  const cached = await readCachedRepoFile(cache, repoName, commitOid, relPath);
  if (cached) return cached;

  const nativeRead = await tryReadRepoFileNative({
    artifacts,
    repoName,
    relPath,
    commitOid,
    ...(cache ? { cache } : {}),
  });
  if (nativeRead) return nativeRead;

  const resolved = await resolveReadHead(artifacts, repoName, cache);
  if (!resolved.headOid) {
    throw new HttpError(
      404,
      `Commit "${commitOid.slice(0, 7)}" not found`,
      undefined,
      "commit_not_found",
    );
  }

  let { fs, dir } = await cloneFromResolvedHead({
    resolved,
    depth: MAX_COMMIT_LOG,
    artifacts,
    repoName,
    ...(cache ? { cache } : {}),
  });
  let commitMeta = await readCommitAtOid(fs, dir, commitOid);
  if (!commitMeta) {
    const full = await cloneFromResolvedHead({
      resolved,
      artifacts,
      repoName,
      ...(cache ? { cache } : {}),
    });
    fs = full.fs;
    dir = full.dir;
    commitMeta = await readCommitAtOid(fs, dir, commitOid);
  }
  if (!commitMeta) {
    throw new HttpError(
      404,
      `Commit "${commitOid.slice(0, 7)}" not found`,
      undefined,
      "commit_not_found",
    );
  }

  let bytes: Uint8Array;
  try {
    const { blob } = await git.readBlob({ fs, dir, oid: commitOid, filepath: relPath });
    bytes = blob;
  } catch {
    throw new HttpError(
      404,
      `File "${relPath}" did not exist at commit ${commitOid.slice(0, 7)}`,
      undefined,
      "file_not_found_at_commit",
    );
  }

  const result = await buildRepoFileReadResult({
    relPath,
    bytes,
    headCommit: commitOid,
    lastModified: new Date(commitMeta.timestampMs).toISOString(),
  });
  writeCachedRepoFile(cache, repoName, commitOid, relPath, result);
  return result;
}

export async function readArtifactsRepoFile(
  artifacts: Artifacts,
  repoName: string,
  rawPath: string,
  options?: {
    readonly cache?: ArtifactsCacheContext;
    readonly branch?: string;
    readonly commitHint?: string;
    readonly at?: string;
  },
): Promise<RepoFileReadResult> {
  const relPath = normalizeRepoRelativePath(rawPath);
  const normalizedBranch = options?.branch ? parseWorkspaceBranchName(options.branch) : undefined;
  if (options?.at) {
    return readArtifactsRepoFileAtCommit(artifacts, repoName, relPath, options.at, options.cache);
  }
  if (options?.commitHint && isValidCommitOid(options.commitHint)) {
    const hinted = await readCachedRepoFile(options.cache, repoName, options.commitHint, relPath);
    if (hinted) return hinted;
  }

  const nativeRead = await tryReadRepoFileNative({
    artifacts,
    repoName,
    relPath,
    ...(normalizedBranch ? { branch: normalizedBranch } : {}),
    ...(options?.cache ? { cache: options.cache } : {}),
  });
  if (nativeRead) return nativeRead;

  const resolved = await resolveReadHead(artifacts, repoName, options?.cache, normalizedBranch);
  if (resolved.headOid) {
    const cached = await readCachedRepoFile(options?.cache, repoName, resolved.headOid, relPath);
    if (cached) return cached;
  }

  const { fs, dir, headCommit } = await cloneFromResolvedHead({
    resolved,
    depth: 1,
    artifacts,
    repoName,
    ...(options?.cache ? { cache: options.cache } : {}),
  });
  let bytes: Uint8Array;
  try {
    bytes = await readBinaryFile(fs, `${dir}/${relPath}`);
  } catch {
    throw new HttpError(404, `File "${relPath}" not found`, undefined, "file_not_found");
  }
  const commits = headCommit ? await readRecentCommits(fs, dir, headCommit) : [];
  const lastModified =
    commits[0]?.timestamp !== undefined ? new Date(commits[0].timestamp).toISOString() : undefined;
  const result = await buildRepoFileReadResult({
    relPath,
    bytes,
    headCommit,
    ...(lastModified ? { lastModified } : {}),
  });
  if (headCommit) {
    writeCachedRepoFile(options?.cache, repoName, headCommit, relPath, result);
  }
  return result;
}

export async function listArtifactsRepoFileHistory(
  artifacts: Artifacts,
  repoName: string,
  rawPath: string,
  options?: {
    readonly cache?: ArtifactsCacheContext;
    readonly branch?: string;
    readonly commitHint?: string;
  },
): Promise<RepoFileHistoryResult> {
  const relPath = normalizeRepoRelativePath(rawPath);
  const normalizedBranch = options?.branch ? parseWorkspaceBranchName(options.branch) : undefined;
  if (options?.commitHint && isValidCommitOid(options.commitHint)) {
    const hinted = await readCachedRepoFileHistory(
      options.cache,
      repoName,
      options.commitHint,
      relPath,
    );
    if (hinted) return hinted;
  }

  const resolved = await resolveReadHead(artifacts, repoName, options?.cache, normalizedBranch);
  if (!resolved.headOid) {
    return { path: relPath, commit: null, commits: [] };
  }
  const cached = await readCachedRepoFileHistory(
    options?.cache,
    repoName,
    resolved.headOid,
    relPath,
  );
  if (cached) return cached;

  const { fs, dir, headCommit } = await cloneFromResolvedHead({
    resolved,
    artifacts,
    repoName,
    ...(options?.cache ? { cache: options.cache } : {}),
  });
  let entries: Awaited<ReturnType<typeof git.log>> = [];
  if (headCommit) {
    try {
      entries = await git.log({ fs, dir, ref: "HEAD", filepath: relPath });
    } catch (err) {
      if (!(isRecord(err) && err.code === "NotFoundError")) {
        throw err;
      }
      entries = [];
    }
  }
  const commits: RepoCommitEntry[] = entries.slice(0, MAX_COMMIT_LOG).map((entry) => ({
    oid: entry.oid,
    shortOid: entry.oid.slice(0, 7),
    message: entry.commit.message.trim(),
    author: entry.commit.author.name,
    timestamp: entry.commit.author.timestamp * 1000,
  }));
  const result: RepoFileHistoryResult = {
    path: relPath,
    commit: headCommit,
    commits,
  };
  if (headCommit) {
    writeCachedRepoFileHistory(options?.cache, repoName, headCommit, relPath, result);
  }
  return result;
}

export async function writeArtifactsRepoFile(params: {
  artifacts: Artifacts;
  repoName: string;
  input: RepoFileWriteInput;
  branch?: string;
  accountSecretPatterns: readonly string[];
  cache?: ArtifactsCacheContext;
}): Promise<RepoFileWriteResult> {
  const relPath = normalizeRepoRelativePath(params.input.path);
  const normalizedBranch = params.branch ? parseWorkspaceBranchName(params.branch) : undefined;
  const { bytes, scanText } = decodeWriteBytes(params.input);
  assertNoSecretsInRepoContent(relPath, scanText, params.accountSecretPatterns);

  return runWriteAttempt({
    artifacts: params.artifacts,
    repoName: params.repoName,
    relPath,
    bytes,
    message: params.input.message ?? `Update ${relPath}`,
    ...(normalizedBranch ? { branch: normalizedBranch } : {}),
    ...(params.input.precondition ? { precondition: params.input.precondition } : {}),
    ...(params.cache ? { cache: params.cache } : {}),
    attempt: 1,
  });
}

async function runWriteAttempt(params: {
  artifacts: Artifacts;
  repoName: string;
  relPath: string;
  bytes: Uint8Array;
  message: string;
  branch?: string;
  precondition?: RepoWritePrecondition;
  cache?: ArtifactsCacheContext;
  attempt: number;
}): Promise<RepoFileWriteResult> {
  const { fs, dir, remote, branch, auth, headCommit } = await cloneMainIntoMemory({
    artifacts: params.artifacts,
    repoName: params.repoName,
    scope: "write",
    ...(params.branch ? { branch: params.branch } : {}),
    depth: 1,
  });

  const allFiles = fs.listWorkingFiles(dir);
  const conflict = hasPathHierarchyConflict(allFiles, params.relPath);
  if (conflict) {
    throw new HttpError(409, conflict, undefined, "operation_not_supported");
  }

  let existingBytes: Uint8Array | null = null;
  let existingSha256: string | null = null;
  let existingMode = 0o100644;
  if (headCommit && allFiles.includes(params.relPath)) {
    try {
      const [readBytes, st] = await Promise.all([
        readBinaryFile(fs, `${dir}/${params.relPath}`),
        fs.stat(`${dir}/${params.relPath}`),
      ]);
      existingBytes = readBytes;
      existingSha256 = await sha256HexBytes(existingBytes);
      existingMode = (st.mode & 0o111) !== 0 ? 0o100755 : 0o100644;
    } catch {
      existingBytes = null;
      existingSha256 = null;
    }
  }

  if (params.precondition?.mode === "if_none_match" && existingSha256 !== null) {
    throw new HttpError(
      412,
      `Resource already exists: ${params.relPath}`,
      undefined,
      "already_exists",
      { currentRevision: `sha256:${existingSha256}` },
    );
  }
  if (params.precondition?.mode === "if_match") {
    if (existingSha256 === null) {
      throw new HttpError(404, `File "${params.relPath}" not found`, undefined, "file_not_found");
    }
    const currentRevision = `sha256:${existingSha256}`;
    if (currentRevision !== params.precondition.expectedRevision) {
      throw new HttpError(
        412,
        `ifMatch does not match current revision of ${params.relPath}`,
        undefined,
        "revision_mismatch",
        { currentRevision },
      );
    }
  }

  const newSha256 = await sha256HexBytes(params.bytes);
  if (headCommit && existingBytes && bytesEqual(existingBytes, params.bytes)) {
    const commits = await readRecentCommits(fs, dir, headCommit);
    const lastModified =
      commits[0]?.timestamp !== undefined
        ? new Date(commits[0].timestamp).toISOString()
        : new Date().toISOString();
    return {
      path: params.relPath,
      size: params.bytes.byteLength,
      commit: headCommit,
      changed: false,
      sha256: newSha256,
      ...(existingSha256 !== null ? { previousSha256: existingSha256 } : {}),
      lastModified,
    };
  }

  await fs.writeFile(`${dir}/${params.relPath}`, params.bytes, { mode: existingMode });
  await git.add({ fs, dir, filepath: params.relPath });
  const nowIso = new Date().toISOString();
  const commit = await git.commit({
    fs,
    dir,
    message: params.message,
    author: GIT_AUTHOR,
  });

  try {
    await git.push({
      fs,
      http,
      dir,
      url: remote,
      ref: branch,
      onAuth: auth,
    });
  } catch (err) {
    if (params.attempt < MAX_PUSH_ATTEMPTS && isNonFastForwardError(err)) {
      const backoffMs = Math.min(250, 20 * params.attempt + Math.floor(Math.random() * 25));
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      return runWriteAttempt({ ...params, attempt: params.attempt + 1 });
    }
    throw new HttpError(502, `Failed to push ${params.repoName}: ${formatGitError(err)}`);
  }

  const nowMs = Date.now();
  writeCachedRepoSummary(params.cache, params.repoName, commit, {
    lastCommit: { oid: commit, message: params.message, timestamp: nowMs },
    fileCount: countNonPlaceholderFiles(fs, dir),
  });
  const cachedFile = await buildRepoFileReadResult({
    relPath: params.relPath,
    bytes: params.bytes,
    sha256: newSha256,
    headCommit: commit,
    lastModified: nowIso,
  });
  writeCachedRepoFile(params.cache, params.repoName, commit, params.relPath, cachedFile);

  return {
    path: params.relPath,
    size: params.bytes.byteLength,
    commit,
    changed: true,
    sha256: newSha256,
    ...(existingSha256 !== null ? { previousSha256: existingSha256 } : {}),
    lastModified: nowIso,
  };
}

export async function deleteArtifactsRepoPath(params: {
  artifacts: Artifacts;
  repoName: string;
  rawPath: string;
  branch?: string;
  message?: string;
  precondition?: RepoDeletePrecondition;
  cache?: ArtifactsCacheContext;
}): Promise<RepoFileDeleteResult> {
  const isExplicitDir = params.rawPath.trim().endsWith("/");
  const relPath = normalizeRepoRelativePath(params.rawPath, {
    allowTrailingSlash: params.precondition === undefined,
  });
  const normalizedBranch = params.branch ? parseWorkspaceBranchName(params.branch) : undefined;
  return runDeleteAttempt({
    artifacts: params.artifacts,
    repoName: params.repoName,
    relPath,
    isExplicitDir,
    message: params.message?.trim() || `Delete ${relPath}`,
    ...(normalizedBranch ? { branch: normalizedBranch } : {}),
    ...(params.precondition ? { precondition: params.precondition } : {}),
    ...(params.cache ? { cache: params.cache } : {}),
    attempt: 1,
  });
}

async function runDeleteAttempt(params: {
  artifacts: Artifacts;
  repoName: string;
  relPath: string;
  isExplicitDir: boolean;
  message: string;
  branch?: string;
  precondition?: RepoDeletePrecondition;
  cache?: ArtifactsCacheContext;
  attempt: number;
}): Promise<RepoFileDeleteResult> {
  const { fs, dir, remote, branch, auth, headCommit } = await cloneMainIntoMemory({
    artifacts: params.artifacts,
    repoName: params.repoName,
    scope: "write",
    ...(params.branch ? { branch: params.branch } : {}),
    depth: 1,
  });

  const allFiles = fs.listWorkingFiles(dir);
  const folderPrefix = `${params.relPath}/`;
  let targets: string[];
  let previousSha256: string | undefined;

  if (params.precondition) {
    const isExactFile = allFiles.includes(params.relPath);
    if (!isExactFile) {
      if (allFiles.some((p) => p.startsWith(folderPrefix))) {
        throw new HttpError(
          409,
          `Deleting directory "${params.relPath}" is not supported`,
          undefined,
          "operation_not_supported",
        );
      }
      throw new HttpError(404, `Path "${params.relPath}" not found`, undefined, "file_not_found");
    }
    const existingBytes = await readBinaryFile(fs, `${dir}/${params.relPath}`);
    previousSha256 = await sha256HexBytes(existingBytes);
    const currentRevision = `sha256:${previousSha256}`;
    if (currentRevision !== params.precondition.expectedRevision) {
      throw new HttpError(
        412,
        `ifMatch does not match current revision of ${params.relPath}`,
        undefined,
        "revision_mismatch",
        { currentRevision },
      );
    }
    targets = [params.relPath];
  } else {
    targets = params.isExplicitDir
      ? allFiles.filter((p) => p.startsWith(folderPrefix))
      : allFiles.filter((p) => p === params.relPath || p.startsWith(folderPrefix));
    if (targets.length === 0) {
      throw new HttpError(404, `Path "${params.relPath}" not found`, undefined, "file_not_found");
    }
  }

  await Promise.all(targets.map((p) => fs.unlink(`${dir}/${p}`)));
  await targets.reduce<Promise<void>>(
    (chain, filepath) => chain.then(() => git.remove({ fs, dir, filepath })),
    Promise.resolve(),
  );

  if (!headCommit) {
    throw new HttpError(404, `Path "${params.relPath}" not found`, undefined, "file_not_found");
  }

  const commit = await git.commit({
    fs,
    dir,
    message: params.message,
    author: GIT_AUTHOR,
  });

  try {
    await git.push({
      fs,
      http,
      dir,
      url: remote,
      ref: branch,
      onAuth: auth,
    });
  } catch (err) {
    if (params.attempt < MAX_PUSH_ATTEMPTS && isNonFastForwardError(err)) {
      const backoffMs = Math.min(250, 20 * params.attempt + Math.floor(Math.random() * 25));
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      return runDeleteAttempt({ ...params, attempt: params.attempt + 1 });
    }
    throw new HttpError(502, `Failed to push ${params.repoName}: ${formatGitError(err)}`);
  }

  writeCachedRepoSummary(params.cache, params.repoName, commit, {
    lastCommit: { oid: commit, message: params.message, timestamp: Date.now() },
    fileCount: countNonPlaceholderFiles(fs, dir),
  });

  return {
    path: params.relPath,
    deletedFiles: targets,
    commit,
    changed: true,
    ...(previousSha256 !== undefined ? { previousSha256 } : {}),
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function resolveConnectedProviderTokenForImport(params: {
  readonly rawUrl: string;
  readonly allowRawSkillFile: boolean;
  readonly githubToken: string | null;
  readonly gitlabCred: { readonly accessToken: string; readonly baseUrl: string } | null;
}): { readonly token?: string; readonly authUsername?: string } {
  let cloneUrl: string;
  try {
    cloneUrl = parseExternalGitSource({
      rawUrl: params.rawUrl,
      allowRawSkillFile: params.allowRawSkillFile,
    }).cloneUrl;
  } catch {
    return {};
  }
  let parsed: URL;
  try {
    parsed = new URL(cloneUrl);
  } catch {
    return {};
  }
  const host = parsed.hostname.toLowerCase();
  if (
    params.githubToken &&
    (host === "github.com" || host === "www.github.com" || host === "raw.githubusercontent.com")
  ) {
    return { token: params.githubToken, authUsername: "x-access-token" };
  }
  if (params.gitlabCred) {
    try {
      const gitlabOrigin = new URL(params.gitlabCred.baseUrl).origin;
      if (parsed.origin === gitlabOrigin) {
        return { token: params.gitlabCred.accessToken, authUsername: "oauth2" };
      }
    } catch {
      // ignore malformed baseUrl
    }
  }
  return {};
}

export async function executeAccountRepoFileAction(params: {
  readonly storage: CoreReposStorageLike;
  readonly env: McpfsDurableEnv;
  readonly repoInitLock: AsyncMutex;
  readonly repoWriteLock: AsyncMutex;
  readonly userId: string;
  readonly action: RepoFileAction;
  readonly selfOrigin: string;
  readonly cache?: ArtifactsCacheContext;
}): Promise<RepoFileActionResult> {
  const { storage, env, repoInitLock, repoWriteLock, userId, action, selfOrigin, cache } = params;

  if (action.scope === "github") {
    if (action.op === "status") {
      return getGitHubConnectionStatus({ storage, env });
    }
    if (action.op === "oauthStart") {
      return startGitHubOAuth({
        storage,
        env,
        userId,
        returnTo: action.returnTo,
        origin: action.origin,
        callbackUrl: action.callbackUrl,
      });
    }
    if (action.op === "oauthComplete") {
      return completeGitHubOAuth({
        storage,
        env,
        userId,
        selfOrigin,
        state: action.state,
        code: action.code,
        callbackUrl: action.callbackUrl,
      });
    }
    if (action.op === "disconnect") {
      return disconnectGitHub({ storage });
    }
    if (action.op === "listRepos") {
      return listConnectedGitHubRepos({
        storage,
        env,
        userId,
        selfOrigin,
        ...(action.query !== undefined ? { query: action.query } : {}),
        ...(action.page !== undefined ? { page: action.page } : {}),
      });
    }
    return inspectGitHubRepo({
      storage,
      env,
      userId,
      selfOrigin,
      repo: action.repo,
      ...(action.branch !== undefined ? { branch: action.branch } : {}),
    });
  }

  if (action.scope === "gitlab") {
    if (action.op === "status") {
      return getGitLabConnectionStatus({ storage, env });
    }
    if (action.op === "oauthStart") {
      return startGitLabOAuth({
        storage,
        env,
        userId,
        returnTo: action.returnTo,
        origin: action.origin,
        callbackUrl: action.callbackUrl,
      });
    }
    if (action.op === "oauthComplete") {
      return completeGitLabOAuth({
        storage,
        env,
        userId,
        selfOrigin,
        state: action.state,
        code: action.code,
        callbackUrl: action.callbackUrl,
      });
    }
    if (action.op === "disconnect") {
      return disconnectGitLab({ storage });
    }
    if (action.op === "listRepos") {
      return listConnectedGitLabRepos({
        storage,
        env,
        userId,
        selfOrigin,
        ...(action.query !== undefined ? { query: action.query } : {}),
        ...(action.page !== undefined ? { page: action.page } : {}),
      });
    }
    return inspectGitLabRepo({
      storage,
      env,
      userId,
      selfOrigin,
      repo: action.repo,
      ...(action.branch !== undefined ? { branch: action.branch } : {}),
    });
  }

  // Handle Git import actions before workspace-existence lookup (imported workspace is brand new).
  if (action.op === "import") {
    const [connectedGitHubToken, connectedGitLabCred] = await Promise.all([
      readConnectedGitHubAccessToken({
        storage,
        env,
        userId,
        selfOrigin,
      }).catch(() => null),
      readConnectedGitLabAccessToken({
        storage,
        env,
        userId,
        selfOrigin,
      }).catch(() => null),
    ]);
    const matchedCred = action.input.token
      ? {}
      : resolveConnectedProviderTokenForImport({
          rawUrl: action.input.url,
          allowRawSkillFile: action.scope === "skills",
          githubToken: connectedGitHubToken,
          gitlabCred: connectedGitLabCred,
        });
    const effectiveToken = action.input.token ?? matchedCred.token;
    const effectiveInput = effectiveToken ? { ...action.input, token: effectiveToken } : action.input;
    const gitDeps = {
      ensureAccountMeta: () => ensureAccountMetaRow(storage.sql, userId),
      ensureCoreRepos: () =>
        ensureAccountCoreRepos(storage, env, repoInitLock, userId, ensureAccountMetaRow),
      collectSecretPatterns: async () => {
        const stored = await collectStoredAccountSecretPatterns(storage.sql, env, userId, selfOrigin);
        const extras: string[] = [];
        if (connectedGitHubToken) extras.push(connectedGitHubToken);
        if (connectedGitLabCred?.accessToken) extras.push(connectedGitLabCred.accessToken);
        return extras.length > 0 ? [...stored, ...extras] : stored;
      },
      assertNoSecrets: assertNoSecretsInRepoContent,
    };
    if (action.scope === "skills") {
      return importSkillFromGit({
        env,
        repoWriteLock,
        input: effectiveInput,
        ...(matchedCred.authUsername ? { authUsername: matchedCred.authUsername } : {}),
        deps: gitDeps,
        ...(cache ? { cache } : {}),
      });
    }
    return importWorkspaceFromGit({
      storage,
      env,
      repoWriteLock,
      userId,
      input: effectiveInput,
      ...(matchedCred.authUsername ? { authUsername: matchedCred.authUsername } : {}),
      deps: gitDeps,
      ...(cache ? { cache } : {}),
    });
  }

  // Validate workspace name, relative path, size limit, and secret scan STRICTLY BEFORE
  // touching Cloudflare Artifacts (including lazy core-repo creation) or taking repoWriteLock.
  const validatedWorkspace =
    action.scope === "workspace" ? parseWorkspaceName(action.workspace) : null;
  let accountSecrets: readonly string[] = [];
  if (action.op === "read" || action.op === "history") {
    normalizeRepoRelativePath(action.path);
  } else if (action.op === "delete") {
    normalizeRepoRelativePath(action.path, { allowTrailingSlash: action.precondition === undefined });
  } else if (action.op === "write") {
    const relPath = normalizeRepoRelativePath(action.input.path);
    const { scanText } = decodeWriteBytes(action.input);
    accountSecrets = await collectStoredAccountSecretPatterns(storage.sql, env, userId, selfOrigin);
    assertNoSecretsInRepoContent(relPath, scanText, accountSecrets);
  }

  let repoName: string;
  if (action.scope === "skills") {
    const core = await ensureAccountCoreRepos(
      storage,
      env,
      repoInitLock,
      userId,
      ensureAccountMetaRow,
    );
    repoName = core.skillsRepo;
  } else {
    await ensureAccountMetaRow(storage.sql, userId);
    const wsName = validatedWorkspace ?? parseWorkspaceName(action.workspace);
    const ws = storage.sql
      .exec<WorkspaceRow>(
        "SELECT name, repo, remote, created_at FROM workspaces WHERE name = ?",
        wsName,
      )
      .toArray()[0];
    if (!ws) {
      throw new HttpError(404, `Unknown workspace "${wsName}"`, undefined, "workspace_not_found");
    }
    repoName = ws.repo;
  }

  const validatedBranch =
    action.scope === "workspace" &&
    "branch" in action &&
    action.branch !== undefined
      ? parseWorkspaceBranchName(action.branch)
      : undefined;

  if (action.op === "export") {
    return exportWorkspaceRepo({
      artifacts: env.ARTIFACTS,
      workspace: validatedWorkspace ?? parseWorkspaceName(action.workspace),
      repoName,
      input: action.input,
    });
  }
  if (action.op === "list") {
    return listSkillsRepo(env.ARTIFACTS, repoName, cache);
  }
  if (action.op === "tree") {
    return listWorkspaceRepoTree(
      env.ARTIFACTS,
      validatedWorkspace ?? parseWorkspaceName(action.workspace),
      repoName,
      cache,
      validatedBranch,
    );
  }
  if (action.op === "read") {
    return readArtifactsRepoFile(env.ARTIFACTS, repoName, action.path, {
      ...(cache ? { cache } : {}),
      ...(validatedBranch ? { branch: validatedBranch } : {}),
      ...(action.at ? { at: action.at } : {}),
      ...(action.commitHint ? { commitHint: action.commitHint } : {}),
    });
  }
  if (action.op === "history") {
    return listArtifactsRepoFileHistory(env.ARTIFACTS, repoName, action.path, {
      ...(cache ? { cache } : {}),
      ...(validatedBranch ? { branch: validatedBranch } : {}),
      ...(action.commitHint ? { commitHint: action.commitHint } : {}),
    });
  }
  if (action.op === "write") {
    return repoWriteLock.runExclusive(() =>
      writeArtifactsRepoFile({
        artifacts: env.ARTIFACTS,
        repoName,
        input: action.input,
        ...(validatedBranch ? { branch: validatedBranch } : {}),
        accountSecretPatterns: accountSecrets,
        ...(cache ? { cache } : {}),
      }),
    );
  }
  return repoWriteLock.runExclusive(() =>
    deleteArtifactsRepoPath({
      artifacts: env.ARTIFACTS,
      repoName,
      rawPath: action.path,
      ...(validatedBranch ? { branch: validatedBranch } : {}),
      ...(action.message ? { message: action.message } : {}),
      ...(action.precondition ? { precondition: action.precondition } : {}),
      ...(cache ? { cache } : {}),
    }),
  );
}
