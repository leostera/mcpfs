import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { mintRepoToken } from "../artifacts-sync";
import { MemoryFS } from "../projection/memory-fs";
import type { AsyncMutex } from "../sync-lock";
import {
  HttpError,
  isRecord,
  parseWorkspaceName,
  type RepoCommitEntry,
  type RepoFileAction,
  type RepoFileActionResult,
  type RepoFileDeleteResult,
  type RepoFileEntry,
  type RepoFileReadResult,
  type RepoFileWriteInput,
  type RepoFileWriteResult,
  type SkillSummary,
  type SkillsListResult,
  type WorkspaceLastCommit,
  type WorkspaceRepoInfo,
  type WorkspaceTreeResult,
} from "../types";
import { collectStoredAccountSecretPatterns } from "./oauth-flow";
import { ensureAccountCoreRepos, type CoreReposStorageLike } from "./repos";
import { ensureAccountMetaRow, type WorkspaceRow } from "./store";

const MAX_TEXT_FILE_BYTES = 512 * 1024;
const MAX_PATH_LENGTH = 512;
const MAX_PATH_SEGMENTS = 20;
const MAX_COMMIT_LOG = 15;
const MAX_PUSH_ATTEMPTS = 2;

const GIT_AUTHOR = {
  name: "mcpfs",
  email: "mcpfs@cloudflare.local",
};

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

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
 * Normalize and strictly validate a repository-relative file or folder path.
 * Rejects path traversal (`..`, `.`), leading slashes, backslashes, control chars,
 * and any `.git` path segment.
 */
export function normalizeRepoRelativePath(
  rawPath: string,
  options?: { allowTrailingSlash?: boolean },
): string {
  if (typeof rawPath !== "string") {
    throw new HttpError(400, "Path must be a string", undefined, "invalid_path");
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) {
    throw new HttpError(
      400,
      `Path must be 1..${MAX_PATH_LENGTH} characters`,
      undefined,
      "invalid_path",
    );
  }
  if (/[\0-\x1f\x7f]/.test(trimmed)) {
    throw new HttpError(400, "Path contains invalid control characters", undefined, "invalid_path");
  }
  if (trimmed.includes("\\")) {
    throw new HttpError(400, "Path must use forward slashes '/'", undefined, "invalid_path");
  }
  if (trimmed.startsWith("/")) {
    throw new HttpError(400, "Path must be relative (no leading '/')", undefined, "invalid_path");
  }
  const normalized =
    options?.allowTrailingSlash && trimmed.endsWith("/")
      ? trimmed.replace(/\/+$/, "")
      : trimmed;
  if (!normalized || normalized.endsWith("/")) {
    throw new HttpError(400, "Path must not be empty or end with '/'", undefined, "invalid_path");
  }

  const segments = normalized.split("/");
  if (segments.length > MAX_PATH_SEGMENTS) {
    throw new HttpError(
      400,
      `Path nesting exceeds maximum depth (${MAX_PATH_SEGMENTS})`,
      undefined,
      "invalid_path",
    );
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new HttpError(
        400,
        "Path must not contain empty, '.', or '..' segments",
        undefined,
        "invalid_path",
      );
    }
    if (seg.toLowerCase() === ".git") {
      throw new HttpError(
        400,
        "Path must not reference '.git' internals",
        undefined,
        "invalid_path",
      );
    }
  }
  return segments.join("/");
}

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
  if (isRecord(err) && isRecord(err.data) && Array.isArray(err.data.errors)) {
    const inner = err.data.errors.map((e) => String(e)).join("; ");
    return `${base} [${inner}]`;
  }
  return base;
}

function isNonFastForwardError(err: unknown): boolean {
  const msg = formatGitError(err);
  return /PushRejectedError|non-fast-forward|fetch first|rejected|cannot lock ref|not-fast-forward/i.test(
    msg,
  );
}

async function cloneMainIntoMemory(params: {
  artifacts: Artifacts;
  repoName: string;
  scope: "read" | "write";
  depth?: number;
}): Promise<{
  fs: MemoryFS;
  dir: string;
  remote: string;
  auth: () => { username: string; password: string };
  headCommit: string | null;
}> {
  const minted = await mintRepoToken(params.artifacts, params.repoName, params.scope, 600);
  const auth = () => ({ username: "x", password: minted.token });
  const fs = new MemoryFS();
  const dir = "/repo";

  const refs = await git.listServerRefs({
    http,
    url: minted.remote,
    prefix: "refs/heads/main",
    onAuth: auth,
  });
  const hasMain = refs.some((r) => r.ref === "refs/heads/main" && Boolean(r.oid));
  if (!hasMain) {
    await git.init({ fs, dir, defaultBranch: "main" });
    return { fs, dir, remote: minted.remote, auth, headCommit: null };
  }

  await git.clone({
    fs,
    http,
    dir,
    url: minted.remote,
    ref: "main",
    singleBranch: true,
    ...(params.depth !== undefined ? { depth: params.depth } : {}),
    onAuth: auth,
  });
  const headCommit = await git.resolveRef({ fs, dir, ref: "HEAD" });
  return { fs, dir, remote: minted.remote, auth, headCommit };
}

async function readWorkspaceRepoSummaryFromMinted(
  remote: string,
  token: string,
): Promise<{ readonly lastCommit: WorkspaceLastCommit | null; readonly fileCount: number }> {
  try {
    const auth = () => ({ username: "x", password: token });
    const fs = new MemoryFS();
    const dir = "/repo";
    const refs = await git.listServerRefs({
      http,
      url: remote,
      prefix: "refs/heads/main",
      onAuth: auth,
    });
    const hasMain = refs.some((r) => r.ref === "refs/heads/main" && Boolean(r.oid));
    if (!hasMain) {
      return { lastCommit: null, fileCount: 0 };
    }
    await git.clone({
      fs,
      http,
      dir,
      url: remote,
      ref: "main",
      singleBranch: true,
      depth: 1,
      onAuth: auth,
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
    const fileCount = fs
      .listWorkingFiles(dir)
      .filter((relPath) => relPath !== ".gitkeep").length;
    return { lastCommit, fileCount };
  } catch {
    return { lastCommit: null, fileCount: 0 };
  }
}

const WORKSPACE_SUMMARY_CONCURRENCY = 4;

export async function enrichWorkspacesWithSummaries(
  workspaces: readonly WorkspaceRepoInfo[],
): Promise<WorkspaceRepoInfo[]> {
  if (workspaces.length === 0) return [];
  const results: WorkspaceRepoInfo[] = new Array(workspaces.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    const idx = cursor++;
    if (idx >= workspaces.length) return;
    const ws = workspaces[idx];
    if (ws) {
      const summary = await readWorkspaceRepoSummaryFromMinted(ws.remote, ws.token);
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
      return {
        path: relPath,
        size: bytes.byteLength,
        isBinary: isBinaryBytes(bytes),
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
      };
    }),
  );
  return summaries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export async function listSkillsRepo(
  artifacts: Artifacts,
  repoName: string,
): Promise<SkillsListResult> {
  const { fs, dir, headCommit } = await cloneMainIntoMemory({
    artifacts,
    repoName,
    scope: "read",
    depth: MAX_COMMIT_LOG,
  });
  const [files, commits] = await Promise.all([
    collectFileEntries(fs, dir),
    readRecentCommits(fs, dir, headCommit),
  ]);
  const skills = await extractSkillsFromCheckout(fs, dir, files);
  return {
    repo: repoName,
    commit: headCommit,
    skills,
    files,
    commits,
  };
}

export async function listWorkspaceRepoTree(
  artifacts: Artifacts,
  workspace: string,
  repoName: string,
): Promise<WorkspaceTreeResult> {
  const { fs, dir, headCommit } = await cloneMainIntoMemory({
    artifacts,
    repoName,
    scope: "read",
    depth: MAX_COMMIT_LOG,
  });
  const [files, commits] = await Promise.all([
    collectFileEntries(fs, dir),
    readRecentCommits(fs, dir, headCommit),
  ]);
  return {
    workspace,
    repo: repoName,
    commit: headCommit,
    files,
    commits,
  };
}

export async function readArtifactsRepoFile(
  artifacts: Artifacts,
  repoName: string,
  rawPath: string,
): Promise<RepoFileReadResult> {
  const relPath = normalizeRepoRelativePath(rawPath);
  const { fs, dir, headCommit } = await cloneMainIntoMemory({
    artifacts,
    repoName,
    scope: "read",
    depth: 1,
  });
  let bytes: Uint8Array;
  try {
    bytes = await readBinaryFile(fs, `${dir}/${relPath}`);
  } catch {
    throw new HttpError(404, `File "${relPath}" not found`, undefined, "file_not_found");
  }
  const binary = isBinaryBytes(bytes) || bytes.byteLength > MAX_TEXT_FILE_BYTES;
  return {
    path: relPath,
    size: bytes.byteLength,
    isBinary: binary,
    content: binary ? null : strictDecoder.decode(bytes),
    commit: headCommit,
  };
}

export async function writeArtifactsRepoFile(params: {
  artifacts: Artifacts;
  repoName: string;
  input: RepoFileWriteInput;
  accountSecretPatterns: readonly string[];
}): Promise<RepoFileWriteResult> {
  const relPath = normalizeRepoRelativePath(params.input.path);
  const bytes = encoder.encode(params.input.content);
  if (bytes.byteLength > MAX_TEXT_FILE_BYTES) {
    throw new HttpError(
      400,
      `File exceeds maximum size of ${MAX_TEXT_FILE_BYTES} bytes`,
      undefined,
      "file_too_large",
    );
  }
  assertNoSecretsInRepoContent(relPath, params.input.content, params.accountSecretPatterns);

  return runWriteAttempt({
    artifacts: params.artifacts,
    repoName: params.repoName,
    relPath,
    bytes,
    message: params.input.message ?? `Update ${relPath}`,
    attempt: 1,
  });
}

async function runWriteAttempt(params: {
  artifacts: Artifacts;
  repoName: string;
  relPath: string;
  bytes: Uint8Array;
  message: string;
  attempt: number;
}): Promise<RepoFileWriteResult> {
  const { fs, dir, remote, auth, headCommit } = await cloneMainIntoMemory({
    artifacts: params.artifacts,
    repoName: params.repoName,
    scope: "write",
  });

  if (headCommit) {
    try {
      const existing = await readBinaryFile(fs, `${dir}/${params.relPath}`);
      if (bytesEqual(existing, params.bytes)) {
        return {
          path: params.relPath,
          size: params.bytes.byteLength,
          commit: headCommit,
          changed: false,
        };
      }
    } catch {
      // File does not yet exist — proceed to create.
    }
  }

  await fs.writeFile(`${dir}/${params.relPath}`, params.bytes, { mode: 0o100644 });
  await git.add({ fs, dir, filepath: params.relPath });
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
      ref: "main",
      onAuth: auth,
    });
  } catch (err) {
    if (params.attempt < MAX_PUSH_ATTEMPTS && isNonFastForwardError(err)) {
      return runWriteAttempt({ ...params, attempt: params.attempt + 1 });
    }
    throw new HttpError(502, `Failed to push ${params.repoName}: ${formatGitError(err)}`);
  }

  return {
    path: params.relPath,
    size: params.bytes.byteLength,
    commit,
    changed: true,
  };
}

export async function deleteArtifactsRepoPath(params: {
  artifacts: Artifacts;
  repoName: string;
  rawPath: string;
  message?: string;
}): Promise<RepoFileDeleteResult> {
  const relPath = normalizeRepoRelativePath(params.rawPath, { allowTrailingSlash: true });
  return runDeleteAttempt({
    artifacts: params.artifacts,
    repoName: params.repoName,
    relPath,
    message: params.message?.trim() || `Delete ${relPath}`,
    attempt: 1,
  });
}

async function runDeleteAttempt(params: {
  artifacts: Artifacts;
  repoName: string;
  relPath: string;
  message: string;
  attempt: number;
}): Promise<RepoFileDeleteResult> {
  const { fs, dir, remote, auth, headCommit } = await cloneMainIntoMemory({
    artifacts: params.artifacts,
    repoName: params.repoName,
    scope: "write",
  });

  const allFiles = fs.listWorkingFiles(dir);
  const folderPrefix = `${params.relPath}/`;
  const targets = allFiles.filter((p) => p === params.relPath || p.startsWith(folderPrefix));
  if (targets.length === 0) {
    throw new HttpError(404, `Path "${params.relPath}" not found`, undefined, "file_not_found");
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
      ref: "main",
      onAuth: auth,
    });
  } catch (err) {
    if (params.attempt < MAX_PUSH_ATTEMPTS && isNonFastForwardError(err)) {
      return runDeleteAttempt({ ...params, attempt: params.attempt + 1 });
    }
    throw new HttpError(502, `Failed to push ${params.repoName}: ${formatGitError(err)}`);
  }

  return {
    path: params.relPath,
    deletedFiles: targets,
    commit,
    changed: true,
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function executeAccountRepoFileAction(params: {
  readonly storage: CoreReposStorageLike;
  readonly env: { readonly ARTIFACTS: Artifacts; readonly MCPFS_MASTER_KEY?: string };
  readonly repoInitLock: AsyncMutex;
  readonly repoWriteLock: AsyncMutex;
  readonly userId: string;
  readonly action: RepoFileAction;
  readonly selfOrigin: string;
}): Promise<RepoFileActionResult> {
  const { storage, env, repoInitLock, repoWriteLock, userId, action, selfOrigin } = params;

  // Validate workspace name, relative path, size limit, and secret scan STRICTLY BEFORE
  // touching Cloudflare Artifacts (including lazy core-repo creation) or taking repoWriteLock.
  const validatedWorkspace =
    action.scope === "workspace" ? parseWorkspaceName(action.workspace) : null;
  let accountSecrets: readonly string[] = [];
  if (action.op === "read") {
    normalizeRepoRelativePath(action.path);
  } else if (action.op === "delete") {
    normalizeRepoRelativePath(action.path, { allowTrailingSlash: true });
  } else if (action.op === "write") {
    const relPath = normalizeRepoRelativePath(action.input.path);
    const bytes = encoder.encode(action.input.content);
    if (bytes.byteLength > MAX_TEXT_FILE_BYTES) {
      throw new HttpError(
        400,
        `File exceeds maximum size of ${MAX_TEXT_FILE_BYTES} bytes`,
        undefined,
        "file_too_large",
      );
    }
    accountSecrets = await collectStoredAccountSecretPatterns(storage.sql, env, userId, selfOrigin);
    assertNoSecretsInRepoContent(relPath, action.input.content, accountSecrets);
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

  if (action.op === "list") {
    return listSkillsRepo(env.ARTIFACTS, repoName);
  }
  if (action.op === "tree") {
    return listWorkspaceRepoTree(
      env.ARTIFACTS,
      validatedWorkspace ?? parseWorkspaceName(action.workspace),
      repoName,
    );
  }
  if (action.op === "read") {
    return readArtifactsRepoFile(env.ARTIFACTS, repoName, action.path);
  }
  if (action.op === "write") {
    return repoWriteLock.runExclusive(() =>
      writeArtifactsRepoFile({
        artifacts: env.ARTIFACTS,
        repoName,
        input: action.input,
        accountSecretPatterns: accountSecrets,
      }),
    );
  }
  return repoWriteLock.runExclusive(() =>
    deleteArtifactsRepoPath({
      artifacts: env.ARTIFACTS,
      repoName,
      rawPath: action.path,
      ...(action.message ? { message: action.message } : {}),
    }),
  );
}
