import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { MemoryFS } from "./memory-fs";
import { isRecord, type ProjectedFile } from "./types";

export interface PushProjectionResult {
  readonly repo: string;
  readonly remote: string;
  readonly commit: string;
  readonly changed: boolean;
}

const MAX_PUSH_ATTEMPTS = 2;

/**
 * Push a full projected tree to a Cloudflare Artifacts repository on branch `main`.
 *
 * When the repository already has commits on `main`, clones first so each sync
 * creates a real Git commit on top of the previous HEAD (enabling `git log` and
 * `git diff` across upstream schema changes) and skips committing if nothing
 * changed (checking both blob content and executable mode bits).
 */
export async function pushProjectionToArtifacts(params: {
  artifacts: Artifacts;
  repoName: string;
  description: string;
  files: readonly ProjectedFile[];
  commitMessage: string;
}): Promise<PushProjectionResult> {
  const { artifacts, repoName, description, files, commitMessage } = params;
  const { remote, tokenSecret, isFresh } = await ensureArtifactsRepo(artifacts, repoName, description);

  return runPushAttempt({
    repoName,
    remote,
    tokenSecret,
    isFresh,
    files,
    commitMessage,
    attempt: 1,
  });
}

async function runPushAttempt(params: {
  repoName: string;
  remote: string;
  tokenSecret: string;
  isFresh: boolean;
  files: readonly ProjectedFile[];
  commitMessage: string;
  attempt: number;
}): Promise<PushProjectionResult> {
  const { repoName, remote, tokenSecret, isFresh, files, commitMessage, attempt } = params;
  const fs = new MemoryFS();
  const dir = "/repo";
  const auth = () => ({ username: "x", password: tokenSecret });

  const hasParentCommit = await prepareLocalRepo({ fs, dir, remote, repoName, isFresh, auth });
  await applyProjectionToWorktree(fs, dir, files, hasParentCommit);

  if (hasParentCommit && !(await hasStagedTreeDiff(fs, dir))) {
    const headCommit = await git.resolveRef({ fs, dir, ref: "HEAD" });
    return {
      repo: repoName,
      remote,
      commit: headCommit,
      changed: false,
    };
  }

  const commit = await git.commit({
    fs,
    dir,
    message: commitMessage,
    author: {
      name: "mcpfs-artifacts",
      email: "mcpfs@cloudflare.local",
    },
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
    if (attempt < MAX_PUSH_ATTEMPTS && isNonFastForwardError(err)) {
      return runPushAttempt({
        ...params,
        isFresh: false,
        attempt: attempt + 1,
      });
    }
    throw new Error(`Failed to push Artifacts repo ${repoName}: ${formatGitError(err)}`);
  }

  return {
    repo: repoName,
    remote,
    commit,
    changed: true,
  };
}

async function prepareLocalRepo(params: {
  fs: MemoryFS;
  dir: string;
  remote: string;
  repoName: string;
  isFresh: boolean;
  auth: () => { username: string; password: string };
}): Promise<boolean> {
  const { fs, dir, remote, repoName, isFresh, auth } = params;
  if (isFresh) {
    await git.init({ fs, dir, defaultBranch: "main" });
    return false;
  }

  const refs = await git.listServerRefs({
    http,
    url: remote,
    prefix: "refs/heads/main",
    onAuth: auth,
  });
  const hasMain = refs.some((r) => r.ref === "refs/heads/main" && Boolean(r.oid));
  if (!hasMain) {
    await git.init({ fs, dir, defaultBranch: "main" });
    return false;
  }

  try {
    await git.clone({
      fs,
      http,
      dir,
      url: remote,
      ref: "main",
      singleBranch: true,
      onAuth: auth,
    });
    await git.resolveRef({ fs, dir, ref: "HEAD" });
    return true;
  } catch (err) {
    throw new Error(`Failed to clone existing Artifacts repo ${repoName}: ${formatGitError(err)}`);
  }
}

async function applyProjectionToWorktree(
  fs: MemoryFS,
  dir: string,
  files: readonly ProjectedFile[],
  hasParentCommit: boolean,
): Promise<void> {
  const desiredPaths = new Set(files.map((f) => f.path));

  if (hasParentCommit) {
    const staleFiles = fs.listWorkingFiles(dir).filter((relPath) => !desiredPaths.has(relPath));
    await Promise.all(staleFiles.map((relPath) => fs.unlink(`${dir}/${relPath}`)));
    await staleFiles.reduce<Promise<void>>(
      (chain, relPath) => chain.then(() => git.remove({ fs, dir, filepath: relPath })),
      Promise.resolve(),
    );
  }

  await Promise.all(
    files.map((file) =>
      fs.writeFile(`${dir}/${file.path}`, file.content, {
        mode: file.executable ? 0o100755 : 0o100644,
      }),
    ),
  );
  // Stage files sequentially into the Git index (isomorphic-git index writes are not concurrent-safe).
  await files.reduce<Promise<void>>(
    (chain, file) => chain.then(() => git.add({ fs, dir, filepath: file.path })),
    Promise.resolve(),
  );
}

/**
 * Compare the staged Git index against HEAD on BOTH blob OID and POSIX mode bits
 * (`0o100644` vs `0o100755`). `git.statusMatrix` misses mode-only transitions.
 */
export async function hasStagedTreeDiff(fs: MemoryFS, dir: string): Promise<boolean> {
  let diffFound = false;
  await git.walk({
    fs,
    dir,
    trees: [git.TREE({ ref: "HEAD" }), git.STAGE()],
    map: async (filepath, entries) => {
      if (diffFound) return null;
      if (filepath === ".") return undefined;
      const head = entries[0] ?? null;
      const stage = entries[1] ?? null;
      const headType = head ? await head.type() : null;
      const stageType = stage ? await stage.type() : null;

      if (headType === "tree" && stageType === "tree") {
        return undefined;
      }
      if (headType !== stageType) {
        diffFound = true;
        return null;
      }
      if (head && stage && headType === "blob") {
        const [headOid, stageOid, headMode, stageMode] = await Promise.all([
          head.oid(),
          stage.oid(),
          head.mode(),
          stage.mode(),
        ]);
        if (headOid !== stageOid || headMode !== stageMode) {
          diffFound = true;
        }
        return null;
      }
      return undefined;
    },
  });
  return diffFound;
}

function isNonFastForwardError(err: unknown): boolean {
  const msg = formatGitError(err);
  return /PushRejectedError|non-fast-forward|fetch first|rejected|cannot lock ref|not-fast-forward/i.test(msg);
}

function isRepoNotFoundError(err: unknown): boolean {
  const msg = formatGitError(err);
  return /not found|404|does not exist|no such repo/i.test(msg);
}

function formatGitError(err: unknown): string {
  const base = err instanceof Error ? err.message : String(err);
  if (isRecord(err) && isRecord(err.data) && Array.isArray(err.data.errors)) {
    const inner = err.data.errors.map((e) => String(e)).join("; ");
    return `${base} [${inner}]`;
  }
  return base;
}

async function ensureArtifactsRepo(
  artifacts: Artifacts,
  repoName: string,
  description: string,
): Promise<{ remote: string; tokenSecret: string; isFresh: boolean }> {
  let existing: Awaited<ReturnType<Artifacts["get"]>> | null = null;
  let remoteUrl = "";
  try {
    existing = await artifacts.get(repoName);
    const info = await existing.info();
    remoteUrl = info.remote;
  } catch (err) {
    existing?.[Symbol.dispose]?.();
    if (!isRepoNotFoundError(err)) {
      throw err;
    }
    const created = await artifacts.create(repoName, {
      description,
      setDefaultBranch: "main",
    });
    return {
      remote: created.remote,
      tokenSecret: stripTokenExpiry(created.token),
      isFresh: true,
    };
  }

  using repoHandle = existing;
  const token = await repoHandle.createToken("write", 600);
  return {
    remote: remoteUrl,
    tokenSecret: stripTokenExpiry(token.plaintext),
    isFresh: false,
  };
}

export function stripTokenExpiry(token: string): string {
  return token.split("?expires=")[0] ?? token;
}
