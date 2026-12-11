import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { MemoryFS } from "./memory-fs.js";
import { HttpError, normalizeRepoRelativePath, type ProjectedFile } from "../types.js";

const MAX_IMPORT_FILES = 250;
const MAX_IMPORT_FILE_BYTES = 512 * 1024;
const MAX_IMPORT_TOTAL_BYTES = 8 * 1024 * 1024;

const BINARY_SAMPLE_BYTES = 8192;
const lossyDecoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

export interface ParsedExternalGitSource {
  readonly kind: "git" | "raw-skill";
  readonly cloneUrl: string;
  readonly displayUrl: string;
  readonly inferredName: string;
  readonly branch?: string;
  readonly subpath?: string;
}

export interface ImportedGitTree {
  readonly sourceUrl: string;
  readonly sourceCommit: string;
  readonly files: readonly ImportedFileEntry[];
}

export interface ImportedFileEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly scanText: string;
  readonly executable: boolean;
}

function isPrivateOrBlockedHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }
  // IPv6 literals: block loopback, link-local, unique-local, IPv4-mapped
  if (host.includes(":")) {
    if (
      host === "::1" ||
      host === "::" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("::ffff:")
    ) {
      return true;
    }
    return false;
  }
  // IPv4 literal check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  // Require at least one dot for public DNS names
  return !host.includes(".");
}

function sanitizeInferredSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/\.md$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

function normalizeOptionalSubpath(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return undefined;
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg === ".git") {
      throw new HttpError(400, `Invalid subpath "${raw}"`, undefined, "invalid_subpath");
    }
  }
  return segments.join("/");
}

/**
 * Parse a user-provided GitHub shorthand, GitHub tree/blob URL, raw SKILL.md URL,
 * or standard HTTPS Git remote URL into a safe, SSRF-checked external source descriptor.
 */
export function parseExternalGitSource(params: {
  readonly rawUrl: string;
  readonly branch?: string;
  readonly subpath?: string;
  readonly allowRawSkillFile?: boolean;
}): ParsedExternalGitSource {
  const trimmed = params.rawUrl.trim();
  if (!trimmed) {
    throw new HttpError(400, "Missing required field 'url'", undefined, "invalid_url");
  }
  if (trimmed.length > 2048) {
    throw new HttpError(400, "URL exceeds maximum length", undefined, "invalid_url");
  }

  let normalizedInput = trimmed;
  // Allow GitHub shorthand: `owner/repo` or `owner/repo/path/to/dir`
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalizedInput)) {
    if (/^github\.com\//i.test(normalizedInput) || /^gitlab\.com\//i.test(normalizedInput)) {
      normalizedInput = `https://${normalizedInput}`;
    } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/.*)?$/.test(normalizedInput)) {
      const parts = normalizedInput.split("/").filter(Boolean);
      const owner = parts[0] ?? "";
      const repo = parts[1] ?? "";
      const rest = parts.slice(2).join("/");
      normalizedInput = rest
        ? `https://github.com/${owner}/${repo}/tree/HEAD/${rest}`
        : `https://github.com/${owner}/${repo}`;
    } else {
      throw new HttpError(
        400,
        "Expected an https:// Git URL or owner/repo shorthand",
        undefined,
        "invalid_url",
      );
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    throw new HttpError(400, "Invalid Git repository URL", undefined, "invalid_url");
  }

  if (parsed.protocol !== "https:") {
    throw new HttpError(400, "Only https:// Git URLs are allowed", undefined, "invalid_url");
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(
      400,
      "Pass credentials via the optional token field instead of embedding them in the URL",
      undefined,
      "invalid_url",
    );
  }
  if (isPrivateOrBlockedHostname(parsed.hostname)) {
    throw new HttpError(400, "Private or local repository hosts are not allowed", undefined, "ssrf_blocked");
  }

  const explicitBranch = params.branch?.trim() || undefined;
  const explicitSubpath = normalizeOptionalSubpath(params.subpath);

  // Raw single SKILL.md URL support (for skills import only)
  if (
    params.allowRawSkillFile === true &&
    parsed.hostname.toLowerCase() === "raw.githubusercontent.com" &&
    parsed.pathname.toLowerCase().endsWith(".md")
  ) {
    const segs = parsed.pathname.split("/").filter(Boolean);
    const parentName = segs.length >= 2 ? (segs[segs.length - 2] ?? "imported-skill") : "imported-skill";
    return {
      kind: "raw-skill",
      cloneUrl: parsed.toString(),
      displayUrl: parsed.toString(),
      inferredName: sanitizeInferredSlug(parentName, "imported-skill"),
    };
  }

  const pathParts = parsed.pathname.split("/").filter(Boolean);
  const hostLower = parsed.hostname.toLowerCase();

  // GitHub web URLs: /owner/repo, /owner/repo/tree/<branch>/<subpath>, /owner/repo/blob/<branch>/<path>
  if (hostLower === "github.com" && pathParts.length >= 2) {
    const owner = pathParts[0] ?? "";
    const repoRaw = (pathParts[1] ?? "").replace(/\.git$/i, "");
    const cloneUrl = `https://github.com/${owner}/${repoRaw}.git`;

    let urlBranch: string | undefined;
    let urlSubpath: string | undefined;

    if ((pathParts[2] === "tree" || pathParts[2] === "blob") && pathParts.length >= 4) {
      const candidateBranch = pathParts[3] ?? "";
      if (candidateBranch && candidateBranch !== "HEAD") {
        urlBranch = candidateBranch;
      }
      const restParts = pathParts.slice(4);
      if (pathParts[2] === "blob" && restParts.length > 0) {
        // Point to the containing folder when user pastes a blob link to SKILL.md
        const parentParts = restParts.slice(0, -1);
        urlSubpath = parentParts.length > 0 ? normalizeOptionalSubpath(parentParts.join("/")) : undefined;
      } else if (restParts.length > 0) {
        urlSubpath = normalizeOptionalSubpath(restParts.join("/"));
      }
    }

    const finalSubpath = explicitSubpath ?? urlSubpath;
    const finalBranch = explicitBranch ?? urlBranch;
    const lastPart = finalSubpath ? (finalSubpath.split("/").pop() ?? repoRaw) : repoRaw;
    return {
      kind: "git",
      cloneUrl,
      displayUrl: finalSubpath
        ? `https://github.com/${owner}/${repoRaw}/${finalSubpath}`
        : `https://github.com/${owner}/${repoRaw}`,
      inferredName: sanitizeInferredSlug(lastPart, "imported"),
      ...(finalBranch ? { branch: finalBranch } : {}),
      ...(finalSubpath ? { subpath: finalSubpath } : {}),
    };
  }

  if (pathParts.length === 0) {
    throw new HttpError(400, "Git repository URL must include a repository path", undefined, "invalid_url");
  }
  const repoSegment = (pathParts[pathParts.length - 1] ?? "imported").replace(/\.git$/i, "");
  const lastPart = explicitSubpath ? (explicitSubpath.split("/").pop() ?? repoSegment) : repoSegment;
  return {
    kind: "git",
    cloneUrl: parsed.toString(),
    displayUrl: parsed.toString(),
    inferredName: sanitizeInferredSlug(lastPart, "imported"),
    ...(explicitBranch ? { branch: explicitBranch } : {}),
    ...(explicitSubpath ? { subpath: explicitSubpath } : {}),
  };
}

function isLikelyBinary(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, BINARY_SAMPLE_BYTES);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function formatExternalGitError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const statusMatch = /HTTP Error:\s*(\d{3})/i.exec(raw);
  if (statusMatch) {
    const code = statusMatch[1];
    if (code === "401" || code === "403") {
      return "Authentication failed — provide a personal access token for private repositories";
    }
    if (code === "404") {
      return "Repository not found (if it is private, provide a personal access token)";
    }
    return `Remote Git server returned HTTP ${code}`;
  }
  return raw.slice(0, 200);
}

/**
 * Shallow-clone an external HTTPS Git repository into MemoryFS and extract
 * validated, size-checked files (optionally rooted at `subpath`).
 *
 * The optional `token` is used strictly in memory for this single HTTP fetch
 * and is never logged or persisted.
 */
export async function cloneExternalGitFiles(params: {
  readonly source: ParsedExternalGitSource;
  readonly token?: string;
}): Promise<ImportedGitTree> {
  const { source, token } = params;

  if (source.kind === "raw-skill") {
    const headers: Record<string, string> = { "User-Agent": "mcpfs-git-import" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(source.cloneUrl, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new HttpError(
        res.status === 404 ? 404 : 502,
        `Failed to fetch skill file (HTTP ${res.status})`,
        undefined,
        "git_import_failed",
      );
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMPORT_FILE_BYTES) {
      throw new HttpError(400, "Imported skill file is empty or exceeds 512 KB", undefined, "file_too_large");
    }
    return {
      sourceUrl: source.displayUrl,
      sourceCommit: "raw",
      files: [
        {
          path: "SKILL.md",
          bytes,
          scanText: lossyDecoder.decode(bytes),
          executable: false,
        },
      ],
    };
  }

  const fs = new MemoryFS();
  const dir = "/import";
  const cleanToken = token?.trim();

  try {
    await git.clone({
      fs,
      http,
      dir,
      url: source.cloneUrl,
      depth: 1,
      singleBranch: true,
      noTags: true,
      ...(source.branch ? { ref: source.branch } : {}),
      ...(cleanToken
        ? {
            onAuth: () => ({
              username: "x-access-token",
              password: cleanToken,
            }),
          }
        : {}),
    });
  } catch (err) {
    throw new HttpError(400, `Git import failed: ${formatExternalGitError(err)}`, undefined, "git_import_failed");
  }

  let sourceCommit = "unknown";
  try {
    sourceCommit = await git.resolveRef({ fs, dir, ref: "HEAD" });
  } catch {
    throw new HttpError(400, "Source repository has no commits on the selected branch", undefined, "empty_repo");
  }

  const allPaths = fs.listWorkingFiles(dir);
  const prefix = source.subpath ? `${source.subpath}/` : "";
  const selected = prefix
    ? allPaths
        .filter((p) => p.startsWith(prefix))
        .map((p) => ({ fullPath: p, relPath: p.slice(prefix.length) }))
    : allPaths.map((p) => ({ fullPath: p, relPath: p }));

  if (selected.length === 0) {
    throw new HttpError(
      400,
      source.subpath
        ? `Subpath "${source.subpath}" not found or empty in repository`
        : "Source repository contains no files",
      undefined,
      "empty_import",
    );
  }
  if (selected.length > MAX_IMPORT_FILES) {
    throw new HttpError(
      400,
      `Import contains ${selected.length} files, exceeding maximum of ${MAX_IMPORT_FILES} files`,
      undefined,
      "import_too_many_files",
    );
  }

  const readItems = await Promise.all(
    selected.map(async (item) => {
      const normalized = normalizeRepoRelativePath(item.relPath);
      const [stat, rawData] = await Promise.all([
        fs.stat(`${dir}/${item.fullPath}`),
        fs.readFile(`${dir}/${item.fullPath}`),
      ]);
      const rawBytes =
        rawData instanceof Uint8Array ? rawData : new TextEncoder().encode(rawData);
      return { normalized, stat, rawBytes };
    }),
  );

  const entries: ImportedFileEntry[] = [];
  let totalBytes = 0;

  for (const { normalized, stat, rawBytes } of readItems) {
    if (stat.isSymbolicLink()) continue;
    if (rawBytes.byteLength > MAX_IMPORT_FILE_BYTES) {
      throw new HttpError(
        400,
        `Imported file "${normalized}" exceeds maximum size of ${MAX_IMPORT_FILE_BYTES} bytes`,
        undefined,
        "file_too_large",
      );
    }
    totalBytes += rawBytes.byteLength;
    if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
      throw new HttpError(
        400,
        `Total imported size exceeds maximum of ${MAX_IMPORT_TOTAL_BYTES} bytes`,
        undefined,
        "import_too_large",
      );
    }
    entries.push({
      path: normalized,
      bytes: rawBytes,
      scanText: isLikelyBinary(rawBytes) ? "" : lossyDecoder.decode(rawBytes),
      executable: (stat.mode & 0o111) !== 0,
    });
  }

  if (entries.length === 0) {
    throw new HttpError(400, "No regular files found to import", undefined, "empty_import");
  }

  return {
    sourceUrl: source.displayUrl,
    sourceCommit,
    files: entries,
  };
}

/**
 * Convert imported entries into `ProjectedFile[]` suitable for pushing into an Artifacts repo.
 */
export function importedEntriesToProjectedFiles(
  entries: readonly ImportedFileEntry[],
): ProjectedFile[] {
  return entries.map((entry) => ({
    path: entry.path,
    content: entry.bytes,
    executable: entry.executable,
  }));
}

/**
 * Build a standard HTTPS Git clone URL and command using an ephemeral scoped Artifacts token.
 */
export function buildWorkspaceCloneCommand(params: {
  readonly remote: string;
  readonly token: string;
  readonly workspace: string;
}): { readonly cloneUrl: string; readonly cloneCommand: string } {
  const parsed = new URL(params.remote);
  parsed.username = "x";
  parsed.password = params.token;
  const cloneUrl = parsed.toString();
  return {
    cloneUrl,
    cloneCommand: `git clone ${cloneUrl} ${params.workspace}`,
  };
}
