import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { mintRepoToken } from "../artifacts-sync.js";
import { MemoryFS } from "../projection/memory-fs.js";
import type { AsyncMutex } from "../sync-lock.js";
import {
  HttpError,
  isRecord,
  normalizeRepoRelativePath,
  parseWorkspaceName,
  type RepoCommitEntry,
  type RepoDeletePrecondition,
  type RepoFileAction,
  type RepoFileActionResult,
  type RepoFileDeleteResult,
  type RepoFileEntry,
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
const MAX_COMMIT_LOG = 15;
const MAX_PUSH_ATTEMPTS = 2;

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
  const [sha256, commits] = await Promise.all([
    sha256HexBytes(bytes),
    headCommit ? readRecentCommits(fs, dir, headCommit) : Promise.resolve([]),
  ]);
  const lastModified =
    commits[0]?.timestamp !== undefined ? new Date(commits[0].timestamp).toISOString() : undefined;
  const binary = isBinaryBytes(bytes) || bytes.byteLength > MAX_TEXT_FILE_BYTES;
  const blobBase64 =
    binary && bytes.byteLength <= MAX_BINARY_READ_BYTES ? encodeBase64(bytes) : undefined;
  return {
    path: relPath,
    size: bytes.byteLength,
    isBinary: binary,
    content: binary ? null : strictDecoder.decode(bytes),
    ...(blobBase64 !== undefined ? { blobBase64 } : {}),
    sha256,
    ...(lastModified !== undefined ? { lastModified } : {}),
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
  const { bytes, scanText } = decodeWriteBytes(params.input);
  assertNoSecretsInRepoContent(relPath, scanText, params.accountSecretPatterns);

  return runWriteAttempt({
    artifacts: params.artifacts,
    repoName: params.repoName,
    relPath,
    bytes,
    message: params.input.message ?? `Update ${relPath}`,
    ...(params.input.precondition ? { precondition: params.input.precondition } : {}),
    attempt: 1,
  });
}

async function runWriteAttempt(params: {
  artifacts: Artifacts;
  repoName: string;
  relPath: string;
  bytes: Uint8Array;
  message: string;
  precondition?: RepoWritePrecondition;
  attempt: number;
}): Promise<RepoFileWriteResult> {
  const { fs, dir, remote, auth, headCommit } = await cloneMainIntoMemory({
    artifacts: params.artifacts,
    repoName: params.repoName,
    scope: "write",
  });

  const allFiles = fs.listWorkingFiles(dir);
  const conflict = hasPathHierarchyConflict(allFiles, params.relPath);
  if (conflict) {
    throw new HttpError(409, conflict, undefined, "operation_not_supported");
  }

  let existingBytes: Uint8Array | null = null;
  let existingSha256: string | null = null;
  if (headCommit && allFiles.includes(params.relPath)) {
    try {
      existingBytes = await readBinaryFile(fs, `${dir}/${params.relPath}`);
      existingSha256 = await sha256HexBytes(existingBytes);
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

  await fs.writeFile(`${dir}/${params.relPath}`, params.bytes, { mode: 0o100644 });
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
    sha256: newSha256,
    ...(existingSha256 !== null ? { previousSha256: existingSha256 } : {}),
    lastModified: nowIso,
  };
}

export async function deleteArtifactsRepoPath(params: {
  artifacts: Artifacts;
  repoName: string;
  rawPath: string;
  message?: string;
  precondition?: RepoDeletePrecondition;
}): Promise<RepoFileDeleteResult> {
  const relPath = normalizeRepoRelativePath(params.rawPath, {
    allowTrailingSlash: params.precondition === undefined,
  });
  return runDeleteAttempt({
    artifacts: params.artifacts,
    repoName: params.repoName,
    relPath,
    message: params.message?.trim() || `Delete ${relPath}`,
    ...(params.precondition ? { precondition: params.precondition } : {}),
    attempt: 1,
  });
}

async function runDeleteAttempt(params: {
  artifacts: Artifacts;
  repoName: string;
  relPath: string;
  message: string;
  precondition?: RepoDeletePrecondition;
  attempt: number;
}): Promise<RepoFileDeleteResult> {
  const { fs, dir, remote, auth, headCommit } = await cloneMainIntoMemory({
    artifacts: params.artifacts,
    repoName: params.repoName,
    scope: "write",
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
    targets = allFiles.filter((p) => p === params.relPath || p.startsWith(folderPrefix));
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
      ...(action.precondition ? { precondition: action.precondition } : {}),
    }),
  );
}
