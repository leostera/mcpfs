/**
 * Typed helpers and feature-detected wrappers for newer Cloudflare Artifacts
 * binding methods (`repo.listRefs` and `repo.readTreeAtPath`) with clean
 * fallbacks for older bindings and local test mocks.
 */

export type ArtifactsRefType = "commit" | "tag" | "tree" | "blob";

export interface ArtifactsRefEntry {
  readonly name: string;
  readonly shortName?: string;
  readonly kind?: string;
  readonly hash: string;
  readonly type?: ArtifactsRefType;
  readonly target?: string;
}

export interface ArtifactsListRefsOptions {
  readonly prefix?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ArtifactsListRefsResult {
  readonly head: { readonly target: string; readonly hash: string | null } | null;
  readonly refs: readonly ArtifactsRefEntry[];
  readonly cursor?: string;
}

export type ArtifactsTreeAtPathEntryType = "blob" | "tree" | "exec" | "symlink" | "commit";

export interface ArtifactsTreeAtPathEntry {
  readonly name: string;
  readonly path: string;
  readonly type: ArtifactsTreeAtPathEntryType;
  readonly hash: string;
  readonly mode: string;
  readonly size?: number;
}

export interface ArtifactsReadTreeAtPathOptions {
  readonly ref?: string;
  readonly path?: string;
  readonly recursive?: boolean;
  readonly limit?: number;
  readonly maxDepth?: number;
  readonly cursor?: string;
}

export interface ArtifactsReadTreeAtPathResult {
  readonly treeHash: string;
  readonly path: string;
  readonly entries: readonly ArtifactsTreeAtPathEntry[];
  readonly cursor?: string;
  readonly truncated?: boolean;
  readonly incomplete?: boolean;
}

export interface ArtifactsRepoWithListRefs {
  listRefs(options?: ArtifactsListRefsOptions): Promise<ArtifactsListRefsResult>;
}

export interface ArtifactsRepoWithReadTreeAtPath {
  readTreeAtPath(
    options?: ArtifactsReadTreeAtPathOptions,
  ): Promise<ArtifactsReadTreeAtPathResult | null>;
}

export interface NativeBranchListResult {
  readonly defaultBranch: string;
  readonly headHash: string | null;
  readonly branches: readonly string[];
}

export interface NativeTreeWalkResult {
  readonly exists: boolean;
  readonly treeHash: string | null;
  readonly entries: readonly ArtifactsTreeAtPathEntry[];
  readonly incomplete: boolean;
}

const HEADS_PREFIX = "refs/heads/";
const LIST_REFS_PAGE_LIMIT = 100;
const MAX_LIST_REFS_PAGES = 20;
const READ_TREE_PAGE_LIMIT = 1000;
const MAX_READ_TREE_PAGES = 40;

export function hasListRefs(
  repo: ArtifactsRepo,
): repo is ArtifactsRepo & ArtifactsRepoWithListRefs {
  return typeof Reflect.get(repo, "listRefs") === "function";
}

export function hasReadTreeAtPath(
  repo: ArtifactsRepo,
): repo is ArtifactsRepo & ArtifactsRepoWithReadTreeAtPath {
  return typeof Reflect.get(repo, "readTreeAtPath") === "function";
}

function stripHeadsPrefix(refName: string | undefined): string | null {
  if (!refName) return null;
  const trimmed = refName.trim();
  if (!trimmed.startsWith(HEADS_PREFIX)) return null;
  const branch = trimmed.slice(HEADS_PREFIX.length);
  return branch.length > 0 ? branch : null;
}

function sortBranchesWithDefault(
  names: Iterable<string>,
  defaultBranch: string,
): readonly string[] {
  const unique = Array.from(new Set(Array.from(names).filter((b) => b.length > 0)));
  if (unique.length === 0) return [defaultBranch];
  return unique.sort((a, b) => {
    if (a === defaultBranch && b !== defaultBranch) return -1;
    if (b === defaultBranch && a !== defaultBranch) return 1;
    if (a === "main" && b !== "main") return -1;
    if (b === "main" && a !== "main") return 1;
    return a.localeCompare(b);
  });
}

/**
 * List branch names using `repo.listRefs({ prefix: "refs/heads/", limit: 100 })`.
 * Returns `null` when `listRefs` is unavailable or fails so callers can fall back.
 */
export async function listRepoBranchesNative(
  repo: ArtifactsRepo,
  fallbackDefaultBranch = "main",
): Promise<NativeBranchListResult | null> {
  if (!hasListRefs(repo)) return null;
  const repoWithRefs = repo;

  try {
    const collected = new Set<string>();
    let headTarget: string | null = null;
    let headHash: string | null = null;

    async function fetchPage(cursor: string | undefined, pageIndex: number): Promise<void> {
      const page = await repoWithRefs.listRefs({
        prefix: HEADS_PREFIX,
        limit: LIST_REFS_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      if (pageIndex === 0 && page.head) {
        headTarget = stripHeadsPrefix(page.head.target);
        headHash = page.head.hash ?? null;
      }
      for (const ref of page.refs) {
        const branch = stripHeadsPrefix(ref.name);
        if (branch) collected.add(branch);
      }
      if (page.cursor && pageIndex + 1 < MAX_LIST_REFS_PAGES) {
        await fetchPage(page.cursor, pageIndex + 1);
      }
    }

    await fetchPage(undefined, 0);
    const defaultBranch = headTarget ?? fallbackDefaultBranch;
    if (collected.size === 0 && headHash) {
      collected.add(defaultBranch);
    }
    return {
      defaultBranch,
      headHash,
      branches: sortBranchesWithDefault(collected, defaultBranch),
    };
  } catch {
    return null;
  }
}

/**
 * Recursively list a repository tree using `repo.readTreeAtPath`.
 * Repeats the exact original `ref` and traversal options on every cursor page.
 * Returns `null` when `readTreeAtPath` is unavailable or throws so callers can fall back.
 */
export async function readRepoTreeRecursiveNative(
  repo: ArtifactsRepo,
  options?: {
    readonly ref?: string;
    readonly path?: string;
    readonly maxFiles?: number;
    readonly maxDepth?: number;
    readonly pageLimit?: number;
  },
): Promise<NativeTreeWalkResult | null> {
  if (!hasReadTreeAtPath(repo)) return null;
  const repoWithTree = repo;

  const pageLimit = Math.min(Math.max(options?.pageLimit ?? READ_TREE_PAGE_LIMIT, 1), 1000);
  const maxFiles = options?.maxFiles ?? 20_000;
  const baseOpts: Omit<ArtifactsReadTreeAtPathOptions, "cursor"> = {
    ...(options?.ref ? { ref: options.ref } : {}),
    ...(options?.path ? { path: options.path } : {}),
    recursive: true,
    limit: pageLimit,
    ...(options?.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
  };

  try {
    const entries: ArtifactsTreeAtPathEntry[] = [];
    let treeHash: string | null = null;
    let incomplete = false;
    let exists = true;

    async function fetchPage(cursor: string | undefined, pageIndex: number): Promise<void> {
      const page = await repoWithTree.readTreeAtPath({
        ...baseOpts,
        ...(cursor ? { cursor } : {}),
      });
      if (!page) {
        if (pageIndex === 0) {
          exists = false;
        }
        return;
      }
      if (pageIndex === 0) {
        treeHash = page.treeHash;
      }
      if (page.incomplete || page.truncated) {
        incomplete = true;
      }
      for (const entry of page.entries) {
        entries.push(entry);
      }
      const fileEntriesCount = entries.reduce(
        (acc, item) => (item.type === "blob" || item.type === "exec" ? acc + 1 : acc),
        0,
      );
      if (fileEntriesCount >= maxFiles) {
        if (page.cursor) incomplete = true;
        return;
      }
      if (page.cursor && pageIndex + 1 < MAX_READ_TREE_PAGES) {
        await fetchPage(page.cursor, pageIndex + 1);
      } else if (page.cursor) {
        incomplete = true;
      }
    }

    await fetchPage(undefined, 0);
    return {
      exists,
      treeHash,
      entries,
      incomplete,
    };
  } catch {
    return null;
  }
}

export interface LegacyReadTreeFile {
  readonly path: string;
  readonly name: string;
  readonly hash: string;
  readonly size: number;
}

/**
 * Batched BFS tree walk using legacy `repo.readTree(hash)` (no `await` in loop).
 * Used as fallback when `repo.readTreeAtPath` is not available (e.g. local mocks).
 */
export async function walkRepoTreeViaReadTreeFallback(
  repo: ArtifactsRepo,
  rootTreeHash: string,
  options?: {
    readonly maxDirs?: number;
    readonly maxFiles?: number;
    readonly batchSize?: number;
  },
): Promise<readonly LegacyReadTreeFile[]> {
  if (typeof repo.readTree !== "function" || !rootTreeHash) {
    return [];
  }
  const maxDirs = options?.maxDirs ?? 2000;
  const maxFiles = options?.maxFiles ?? 20_000;
  const batchSize = options?.batchSize ?? 8;
  const files: LegacyReadTreeFile[] = [];
  const queue: Array<{ readonly hash: string; readonly prefix: string }> = [
    { hash: rootTreeHash, prefix: "" },
  ];
  let dirsVisited = 0;

  async function processNextBatch(): Promise<void> {
    if (queue.length === 0 || dirsVisited >= maxDirs || files.length >= maxFiles) {
      return;
    }
    const batch = queue.splice(0, batchSize);
    dirsVisited += batch.length;
    const trees = await Promise.all(
      batch.map(async (item) => ({
        prefix: item.prefix,
        entries: (await repo.readTree(item.hash)) ?? [],
      })),
    );
    for (const { prefix, entries } of trees) {
      for (const entry of entries) {
        const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.type === "tree") {
          queue.push({ hash: entry.hash, prefix: fullPath });
        } else if (entry.type === "blob" || entry.type === "exec") {
          if (files.length >= maxFiles) break;
          files.push({
            path: fullPath,
            name: entry.name,
            hash: entry.hash,
            size: 0,
          });
        }
      }
    }
    await processNextBatch();
  }

  await processNextBatch();
  return files;
}

/**
 * Count non-`.gitkeep` files in a repo using `readTreeAtPath` when available,
 * falling back to `readTree(treeHash)` BFS.
 */
export async function countRepoFilesNative(
  repo: ArtifactsRepo,
  options: {
    readonly ref?: string;
    readonly fallbackTreeHash?: string;
    readonly maxDirs?: number;
    readonly maxFiles?: number;
  },
): Promise<number> {
  const nativeTree = await readRepoTreeRecursiveNative(repo, {
    ...(options.ref ? { ref: options.ref } : {}),
    ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
  });
  if (nativeTree) {
    if (!nativeTree.exists) return 0;
    let count = 0;
    for (const entry of nativeTree.entries) {
      if ((entry.type === "blob" || entry.type === "exec") && entry.path !== ".gitkeep") {
        count += 1;
      }
    }
    return count;
  }
  if (!options.fallbackTreeHash) return 0;
  const legacyFiles = await walkRepoTreeViaReadTreeFallback(repo, options.fallbackTreeHash, {
    ...(options.maxDirs !== undefined ? { maxDirs: options.maxDirs } : {}),
    ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
  });
  return legacyFiles.filter((f) => f.path !== ".gitkeep").length;
}
