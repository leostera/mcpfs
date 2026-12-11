import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { ensureRepoWithSeed, mintRepoToken, pushProjectionToArtifacts } from "../../artifacts-sync.js";
import { assertNoSecretsInProjectedFiles } from "../../secrets.js";
import { writeCachedRepoSummary, type ArtifactsCacheContext } from "../../projection/artifacts-cache.js";
import {
  buildWorkspaceCloneCommand,
  cloneExternalGitFiles,
  importedEntriesToProjectedFiles,
  parseExternalGitSource,
  type ImportedGitTree,
  type ParsedExternalGitSource,
} from "../../projection/git-import.js";
import { MemoryFS } from "../../projection/memory-fs.js";
import type { AsyncMutex } from "../../sync-lock.js";
import {
  HttpError,
  isRecord,
  normalizeRepoRelativePath,
  parseWorkspaceName,
  type SkillImportInput,
  type SkillImportResult,
  type WorkspaceExportInput,
  type WorkspaceExportResult,
  type WorkspaceImportInput,
  type WorkspaceImportResult,
} from "../../types.js";

export interface RepoGitOpsStorageLike {
  readonly sql: {
    exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): { toArray(): T[] };
  };
  transactionSync<T>(closure: () => T): T;
}

type WorkspaceRowLike = {
  readonly name: string;
  readonly repo: string;
  readonly remote: string;
  readonly created_at: string;
  readonly [key: string]: SqlStorageValue;
};

type DeletedWorkspaceRowLike = {
  readonly name: string;
  readonly deleted_at_ms: number;
  readonly [key: string]: SqlStorageValue;
};

export interface RepoGitOpsDeps {
  readonly ensureAccountMeta: () => Promise<{ readonly user_slug: string }>;
  readonly ensureCoreRepos: () => Promise<{ readonly skillsRepo: string }>;
  readonly collectSecretPatterns: () => Promise<readonly string[]>;
  readonly assertNoSecrets: (
    relPath: string,
    content: string,
    accountSecretPatterns: readonly string[],
  ) => void;
  readonly cloneExternal?: (params: {
    readonly source: ParsedExternalGitSource;
    readonly token?: string;
    readonly authUsername?: string;
  }) => Promise<ImportedGitTree>;
  readonly nowMs?: () => number;
}

const DEFAULT_EXPORT_TTL_SECONDS = 3600;
const MIN_EXPORT_TTL_SECONDS = 300;
const MAX_EXPORT_TTL_SECONDS = 86_400;
const MAX_PUSH_ATTEMPTS = 6;

const GIT_AUTHOR = {
  name: "mcpfs",
  email: "mcpfs@cloudflare.local",
};

function isNonFastForwardError(err: unknown): boolean {
  if (
    isRecord(err) &&
    (err.code === "PushRejectedError" || err.code === "UpdateBranchError")
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /PushRejectedError|UpdateBranchError|non-fast-forward|not-fast-forward|rejected|fetch first|cannot lock ref|incorrect old value|one or more branches were not updated|already exists|409/i.test(
    msg,
  );
}

function hasNullByte(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function ensureDeletedWorkspacesTable(storage: RepoGitOpsStorageLike): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS deleted_workspaces (
      name TEXT PRIMARY KEY,
      deleted_at_ms INTEGER NOT NULL
    );
  `);
}

function queryDeletedWorkspaceTimestamp(
  storage: RepoGitOpsStorageLike,
  wsName: string,
): number | null {
  ensureDeletedWorkspacesTable(storage);
  const row = storage.sql
    .exec<DeletedWorkspaceRowLike>(
      "SELECT name, deleted_at_ms FROM deleted_workspaces WHERE name = ?",
      wsName,
    )
    .toArray()[0];
  return row ? Number(row.deleted_at_ms) : null;
}

export async function exportWorkspaceRepo(params: {
  readonly artifacts: Artifacts;
  readonly workspace: string;
  readonly repoName: string;
  readonly input: WorkspaceExportInput;
}): Promise<WorkspaceExportResult> {
  const access: "read" | "write" = params.input.access === "write" ? "write" : "read";
  const rawTtl = params.input.ttlSeconds ?? DEFAULT_EXPORT_TTL_SECONDS;
  const ttlSeconds = Math.max(
    MIN_EXPORT_TTL_SECONDS,
    Math.min(MAX_EXPORT_TTL_SECONDS, Math.floor(rawTtl)),
  );

  const minted = await mintRepoToken(params.artifacts, params.repoName, access, ttlSeconds);
  const { cloneUrl, cloneCommand } = buildWorkspaceCloneCommand({
    remote: minted.remote,
    token: minted.token,
    workspace: params.workspace,
  });

  return {
    workspace: params.workspace,
    repo: params.repoName,
    remote: minted.remote,
    token: minted.token,
    expiresAt: minted.expiresAt,
    access,
    cloneUrl,
    cloneCommand,
  };
}

export async function importWorkspaceFromGit(params: {
  readonly storage: RepoGitOpsStorageLike;
  readonly env: { readonly ARTIFACTS: Artifacts };
  readonly repoWriteLock: AsyncMutex;
  readonly userId: string;
  readonly input: WorkspaceImportInput;
  readonly authUsername?: string;
  readonly deps: RepoGitOpsDeps;
  readonly cache?: ArtifactsCacheContext;
}): Promise<WorkspaceImportResult> {
  const source = parseExternalGitSource({
    rawUrl: params.input.url,
    ...(params.input.branch ? { branch: params.input.branch } : {}),
    ...(params.input.subpath ? { subpath: params.input.subpath } : {}),
    allowRawSkillFile: false,
  });

  const wsName = parseWorkspaceName(params.input.name ?? source.inferredName);
  const meta = await params.deps.ensureAccountMeta();
  const nowMs = params.deps.nowMs ?? Date.now;

  // Fast pre-flight existence check BEFORE touching the untrusted external network.
  const preExisting = params.storage.sql
    .exec<WorkspaceRowLike>(
      "SELECT name, repo, remote, created_at FROM workspaces WHERE name = ?",
      wsName,
    )
    .toArray()[0];
  if (preExisting) {
    throw new HttpError(
      409,
      `Workspace "${wsName}" already exists; choose a different name`,
      undefined,
      "workspace_exists",
    );
  }

  // Record start timestamp so we can detect if this workspace was created and explicitly
  // deleted while our external clone was in flight (prevents tombstone resurrection).
  const importStartedAtMs = nowMs();

  // Clone and scan strictly OUTSIDE repoWriteLock and BEFORE provisioning any Artifacts state.
  const cloneFn = params.deps.cloneExternal ?? cloneExternalGitFiles;
  const imported = await cloneFn({
    source,
    ...(params.input.token ? { token: params.input.token } : {}),
    ...(params.authUsername ? { authUsername: params.authUsername } : {}),
  });

  const accountSecrets = await params.deps.collectSecretPatterns();
  for (const file of imported.files) {
    params.deps.assertNoSecrets(file.path, file.scanText, accountSecrets);
  }

  const repoName = `u-${meta.user_slug}-ws-${wsName}`;
  const projected = importedEntriesToProjectedFiles(imported.files);
  assertNoSecretsInProjectedFiles(projected, accountSecrets);
  const commitMessage = `mcpfs: import workspace "${wsName}" from ${imported.sourceUrl}`;
  const nonPlaceholderCount = imported.files.filter((f) => f.path !== ".gitkeep").length;

  return params.repoWriteLock.runExclusive(async () => {
    // Re-check existence under lock so concurrent imports racing for the same name never clobber.
    const existing = params.storage.sql
      .exec<WorkspaceRowLike>(
        "SELECT name, repo, remote, created_at FROM workspaces WHERE name = ?",
        wsName,
      )
      .toArray()[0];
    if (existing) {
      throw new HttpError(
        409,
        `Workspace "${wsName}" already exists; choose a different name`,
        undefined,
        "workspace_exists",
      );
    }

    const deletedAtMs = queryDeletedWorkspaceTimestamp(params.storage, wsName);
    if (deletedAtMs !== null && deletedAtMs >= importStartedAtMs) {
      throw new HttpError(
        409,
        `Workspace "${wsName}" was deleted while import was in progress`,
        undefined,
        "workspace_deleted_during_import",
      );
    }

    const seeded = await ensureRepoWithSeed({
      artifacts: params.env.ARTIFACTS,
      repoName,
      description: `mcpfs workspace "${wsName}" for ${params.userId}`,
      seedFiles: projected,
      commitMessage,
    });

    // If the Artifacts repo existed from a previously deleted workspace, push the imported tree on top.
    let finalCommit = seeded.commit;
    let finalRemote = seeded.remote;
    if (!seeded.created) {
      assertNoSecretsInProjectedFiles(projected, accountSecrets);
      const pushed = await pushProjectionToArtifacts({
        artifacts: params.env.ARTIFACTS,
        repoName,
        description: `mcpfs workspace "${wsName}" for ${params.userId}`,
        files: projected,
        commitMessage,
      });
      finalCommit = pushed.commit;
      finalRemote = pushed.remote;
    }

    const createdAt = new Date(nowMs()).toISOString();
    params.storage.transactionSync(() => {
      ensureDeletedWorkspacesTable(params.storage);
      params.storage.sql.exec("DELETE FROM deleted_workspaces WHERE name = ?", wsName);
      params.storage.sql.exec(
        `INSERT INTO workspaces (name, repo, remote, created_at)
         VALUES (?, ?, ?, ?)`,
        wsName,
        repoName,
        finalRemote,
        createdAt,
      );
    });

    writeCachedRepoSummary(params.cache, repoName, finalCommit, {
      lastCommit: { oid: finalCommit, message: commitMessage, timestamp: nowMs() },
      fileCount: nonPlaceholderCount,
    });

    return {
      workspace: wsName,
      repo: repoName,
      remote: finalRemote,
      sourceUrl: imported.sourceUrl,
      commit: finalCommit,
      fileCount: nonPlaceholderCount,
      created: true,
    };
  });
}

function validateSkillFolderName(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(cleaned)) {
    throw new HttpError(
      400,
      "Skill name must be 1..64 lowercase letters, digits, '.', '_', or '-'",
      undefined,
      "invalid_skill_name",
    );
  }
  return cleaned;
}

async function ensureParentDirs(fs: MemoryFS, dir: string, relPath: string): Promise<void> {
  const segments = relPath.split("/");
  const parentDirs: string[] = [];
  let acc = dir;
  for (let i = 0; i < segments.length - 1; i++) {
    acc = `${acc}/${segments[i] ?? ""}`;
    parentDirs.push(acc);
  }
  await parentDirs.reduce<Promise<void>>(
    (chain, folder) =>
      chain.then(async () => {
        try {
          await fs.mkdir(folder);
        } catch {
          // Directory already exists
        }
      }),
    Promise.resolve(),
  );
}

async function writeSkillFilesToArtifacts(params: {
  readonly artifacts: Artifacts;
  readonly repoName: string;
  readonly skillName: string;
  readonly files: readonly {
    readonly relPath: string;
    readonly bytes: Uint8Array;
    readonly executable: boolean;
  }[];
  readonly commitMessage: string;
  readonly cache?: ArtifactsCacheContext;
  readonly attempt: number;
}): Promise<{ readonly commit: string; readonly filePaths: readonly string[] }> {
  const minted = await mintRepoToken(params.artifacts, params.repoName, "write", 300);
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
  if (hasMain) {
    await git.clone({
      fs,
      http,
      dir,
      url: minted.remote,
      ref: "main",
      singleBranch: true,
      depth: 1,
      onAuth: auth,
    });
  } else {
    await git.init({ fs, dir, defaultBranch: "main" });
  }

  // Reject colliding imports instead of silently merging over an existing skill folder
  // and leaving stale files or hitting file-vs-directory conflicts.
  const existingFiles = fs.listWorkingFiles(dir);
  const skillPrefix = `${params.skillName}/`;
  const hasConflict = existingFiles.some(
    (p) => p === params.skillName || p.startsWith(skillPrefix),
  );
  if (hasConflict) {
    throw new HttpError(
      409,
      `Skill "${params.skillName}" already exists; choose a different name`,
      undefined,
      "skill_exists",
    );
  }

  const writtenPaths: string[] = [];
  await params.files.reduce<Promise<void>>((chain, file) => {
    return chain.then(async () => {
      const targetRel = normalizeRepoRelativePath(`${params.skillName}/${file.relPath}`);
      writtenPaths.push(targetRel);
      const fullPath = `${dir}/${targetRel}`;
      await ensureParentDirs(fs, dir, targetRel);
      await fs.writeFile(fullPath, file.bytes);
      await fs.chmod(fullPath, file.executable ? 0o100755 : 0o100644);
      await git.add({ fs, dir, filepath: targetRel });
    });
  }, Promise.resolve());

  const commit = await git.commit({
    fs,
    dir,
    message: params.commitMessage,
    author: GIT_AUTHOR,
  });

  try {
    await git.push({
      fs,
      http,
      dir,
      url: minted.remote,
      ref: "main",
      onAuth: auth,
    });
  } catch (err) {
    if (params.attempt < MAX_PUSH_ATTEMPTS && isNonFastForwardError(err)) {
      const backoffMs = Math.min(250, 20 * params.attempt + Math.floor(Math.random() * 25));
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      return writeSkillFilesToArtifacts({ ...params, attempt: params.attempt + 1 });
    }
    throw new HttpError(
      502,
      `Failed to push imported skill: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  writeCachedRepoSummary(params.cache, params.repoName, commit, {
    lastCommit: { oid: commit, message: params.commitMessage, timestamp: Date.now() },
    fileCount: fs.listWorkingFiles(dir).filter((p) => p !== ".gitkeep").length,
  });

  return { commit, filePaths: writtenPaths };
}

export async function importSkillFromGit(params: {
  readonly env: { readonly ARTIFACTS: Artifacts };
  readonly repoWriteLock: AsyncMutex;
  readonly input: SkillImportInput;
  readonly authUsername?: string;
  readonly deps: RepoGitOpsDeps;
  readonly cache?: ArtifactsCacheContext;
}): Promise<SkillImportResult> {
  const source = parseExternalGitSource({
    rawUrl: params.input.url,
    ...(params.input.branch ? { branch: params.input.branch } : {}),
    ...(params.input.subpath ? { subpath: params.input.subpath } : {}),
    allowRawSkillFile: true,
  });

  const skillName = validateSkillFolderName(params.input.name ?? source.inferredName);

  const cloneFn = params.deps.cloneExternal ?? cloneExternalGitFiles;
  const imported = await cloneFn({
    source,
    ...(params.input.token ? { token: params.input.token } : {}),
    ...(params.authUsername ? { authUsername: params.authUsername } : {}),
  });

  // Require a SKILL.md (or single markdown file automatically mapped to SKILL.md)
  const skillMdCandidates = imported.files.filter((f) => f.path.toLowerCase() === "skill.md");
  if (skillMdCandidates.length > 1) {
    throw new HttpError(
      400,
      "Imported source contains multiple case-colliding SKILL.md files",
      undefined,
      "duplicate_skill_md",
    );
  }

  const hasSkillMd = skillMdCandidates.length === 1;
  const normalizedFiles = hasSkillMd
    ? imported.files.map((f) => ({
        relPath: f.path.toLowerCase() === "skill.md" ? "SKILL.md" : f.path,
        bytes: f.bytes,
        scanText: f.scanText,
        executable: f.executable,
      }))
    : imported.files.length === 1 && imported.files[0]?.path.toLowerCase().endsWith(".md")
      ? [
          {
            relPath: "SKILL.md",
            bytes: imported.files[0].bytes,
            scanText: imported.files[0].scanText,
            executable: false,
          },
        ]
      : null;

  if (!normalizedFiles) {
    throw new HttpError(
      400,
      "Imported source must contain a SKILL.md file (specify subpath if the skill lives in a subdirectory)",
      undefined,
      "missing_skill_md",
    );
  }

  const skillMdEntry = normalizedFiles.find((f) => f.relPath === "SKILL.md");
  if (!skillMdEntry || hasNullByte(skillMdEntry.bytes) || skillMdEntry.scanText.trim().length === 0) {
    throw new HttpError(
      400,
      "Imported SKILL.md must be a non-empty UTF-8 Markdown file",
      undefined,
      "invalid_skill_md",
    );
  }

  const accountSecrets = await params.deps.collectSecretPatterns();
  for (const file of normalizedFiles) {
    params.deps.assertNoSecrets(`${skillName}/${file.relPath}`, file.scanText, accountSecrets);
  }
  assertNoSecretsInProjectedFiles(
    normalizedFiles.map((f) => ({
      path: `${skillName}/${f.relPath}`,
      content: f.bytes,
      executable: f.executable,
    })),
    accountSecrets,
  );

  const core = await params.deps.ensureCoreRepos();

  const commitMessage = `mcpfs: import skill "${skillName}" from ${imported.sourceUrl}`;
  const written = await params.repoWriteLock.runExclusive(() =>
    writeSkillFilesToArtifacts({
      artifacts: params.env.ARTIFACTS,
      repoName: core.skillsRepo,
      skillName,
      files: normalizedFiles,
      commitMessage,
      ...(params.cache ? { cache: params.cache } : {}),
      attempt: 1,
    }),
  );

  return {
    skill: skillName,
    sourceUrl: imported.sourceUrl,
    commit: written.commit,
    fileCount: written.filePaths.length,
    files: written.filePaths,
  };
}
