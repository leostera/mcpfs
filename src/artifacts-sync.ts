import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { MemoryFS } from "./memory-fs";
import type { ProjectedFile } from "./types";

export interface PushProjectionResult {
  readonly repo: string;
  readonly remote: string;
  readonly commit: string;
  readonly changed: boolean;
}

/**
 * Push a full projected tree to a Cloudflare Artifacts repository on branch `main`.
 *
 * When the repository already has commits on `main`, clones depth-1 first so each
 * sync creates a real Git commit on top of the previous HEAD (enabling `git log`
 * and `git diff` across upstream schema changes) and skips committing if nothing
 * changed.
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

  const fs = new MemoryFS();
  const dir = "/repo";
  const auth = () => ({ username: "x", password: tokenSecret });

  let hasParentCommit = false;
  if (!isFresh) {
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
      hasParentCommit = true;
    } catch (err) {
      const inner =
        typeof err === "object" &&
        err !== null &&
        "data" in err &&
        Array.isArray((err as { data?: { errors?: unknown[] } }).data?.errors)
          ? (err as { data: { errors: unknown[] } }).data.errors.map((e) => String(e)).join("; ")
          : "";
      const msg = err instanceof Error ? `${err.message}${inner ? ` [${inner}]` : ""}` : String(err);
      // Only treat genuinely empty repositories as fresh; surface real clone errors.
      if (!/empty|Could not find|NotFoundError|404/i.test(msg)) {
        throw new Error(`Failed to clone existing Artifacts repo ${repoName}: ${msg}`);
      }
      hasParentCommit = false;
    }
  }

  if (!hasParentCommit) {
    await git.init({ fs, dir, defaultBranch: "main" });
  }

  const desiredPaths = new Set(files.map((f) => f.path));

  // Remove any previously tracked files that are no longer in the projection.
  if (hasParentCommit) {
    const existingFiles = fs.listWorkingFiles(dir);
    for (const relPath of existingFiles) {
      if (!desiredPaths.has(relPath)) {
        await fs.unlink(`${dir}/${relPath}`);
        await git.remove({ fs, dir, filepath: relPath });
      }
    }
  }

  // Write every projected file with its exact executable bit and stage it.
  for (const file of files) {
    const fullPath = `${dir}/${file.path}`;
    await fs.writeFile(fullPath, file.content, {
      mode: file.executable ? 0o100755 : 0o100644,
    });
    await git.add({ fs, dir, filepath: file.path });
  }

  // Check whether anything actually changed relative to HEAD.
  if (hasParentCommit) {
    const matrix = await git.statusMatrix({ fs, dir });
    const hasDiff = matrix.some(([, head, , stage]) => head !== stage);
    if (!hasDiff) {
      const headCommit = await git.resolveRef({ fs, dir, ref: "HEAD" });
      return {
        repo: repoName,
        remote,
        commit: headCommit,
        changed: false,
      };
    }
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

  await git.push({
    fs,
    http,
    dir,
    url: remote,
    ref: "main",
    onAuth: auth,
  });

  return {
    repo: repoName,
    remote,
    commit,
    changed: true,
  };
}

async function ensureArtifactsRepo(
  artifacts: Artifacts,
  repoName: string,
  description: string,
): Promise<{ remote: string; tokenSecret: string; isFresh: boolean }> {
  try {
    using existing = await artifacts.get(repoName);
    const info = await existing.info();
    const token = await existing.createToken("write", 600);
    return {
      remote: info.remote,
      tokenSecret: stripTokenExpiry(token.plaintext),
      isFresh: false,
    };
  } catch {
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
}

export function stripTokenExpiry(token: string): string {
  return token.split("?expires=")[0] ?? token;
}
