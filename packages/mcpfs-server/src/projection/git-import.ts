import git, { type GitHttpRequest, type GitHttpResponse, type HttpClient } from "isomorphic-git";
import { MemoryFS } from "./memory-fs.js";
import {
  HttpError,
  normalizeRepoRelativePath,
  parseWorkspaceName,
  type ProjectedFile,
} from "../types.js";

export const MAX_IMPORT_FILES = 10_000;
export const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_EXTERNAL_HTTP_BYTES = 64 * 1024 * 1024;
const MAX_EXTERNAL_REDIRECTS = 5;
const MAX_TREE_DEPTH = 64;
export const MAX_TREE_ENTRIES_VISITED = 50_000;
const SENSITIVE_QUERY_KEY_RE = /(?:^|[_-])(?:token|secret|key|auth|pass|password|pat|sig|signature)$/i;
const EXTERNAL_FETCH_TIMEOUT_MS = 30_000;

const lossyDecoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

export type ExternalFetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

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

function isPrivateOrReservedIpv4(a: number, b: number, c: number, d: number): boolean {
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast + reserved + broadcast
  return false;
}

/**
 * Parse a normalized IPv6 literal (without brackets) into 8 16-bit hextets.
 * Returns null if the address is malformed.
 */
function parseIpv6Hextets(raw: string): number[] | null {
  const withoutZone = raw.split("%")[0] ?? "";
  if (!withoutZone) return null;

  // Handle trailing dotted IPv4 segment if present (e.g., ::ffff:127.0.0.1)
  let addr = withoutZone;
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4Part = addr.slice(lastColon + 1);
    const v4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4Part);
    if (!v4Match) return null;
    const o1 = Number(v4Match[1]);
    const o2 = Number(v4Match[2]);
    const o3 = Number(v4Match[3]);
    const o4 = Number(v4Match[4]);
    if (o1 > 255 || o2 > 255 || o3 > 255 || o4 > 255) return null;
    const hi = ((o1 << 8) | o2).toString(16);
    const lo = ((o3 << 8) | o4).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  const left = parseSide(halves[0] ?? "");
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSide(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateOrBlockedIpv6(host: string): boolean {
  const h = parseIpv6Hextets(host);
  if (!h) return true; // Fail closed on unparseable IPv6 literals

  const h0 = h[0] ?? 0;
  const h1 = h[1] ?? 0;
  const h2 = h[2] ?? 0;
  const h3 = h[3] ?? 0;
  const h4 = h[4] ?? 0;
  const h5 = h[5] ?? 0;
  const h6 = h[6] ?? 0;
  const h7 = h[7] ?? 0;

  const allPrefixZero64 = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0;
  const allPrefixZero96 = allPrefixZero64 && h4 === 0 && h5 === 0;

  // ::/128 (unspecified), ::1/128 (loopback), and ::/96 (deprecated IPv4-compatible)
  if (allPrefixZero96) return true;
  // ::ffff:0:0/96 (IPv4-mapped) and ::ffff:0:0:0/96 (IPv4-translated)
  if (allPrefixZero64 && ((h4 === 0 && h5 === 0xffff) || (h4 === 0xffff && h5 === 0))) {
    return true;
  }
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (h0 === 0x0064 && h1 === 0xff9b && (h2 === 0 || h2 === 1)) return true;
  // 100::/64 (discard prefix)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // 2001::/32 (Teredo), 2001:db8::/32 (documentation), 2002::/16 (6to4)
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) return true;
  if (h0 === 0x2002) return true;
  // fc00::/7 (Unique Local Addresses)
  if ((h0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local: fe80..febf)
  if ((h0 & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (Multicast)
  if ((h0 & 0xff00) === 0xff00) return true;
  // Embedded private IPv4 fallback check if high 96 bits are unusual
  if (h6 === 0 && h7 === 0 && allPrefixZero64) return true;

  return false;
}

export function isPrivateOrBlockedHostname(rawHost: string): boolean {
  // Strip IPv6 brackets and trailing DNS root dot(s) so `localhost.` cannot bypass checks.
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".lan") ||
    host.endsWith(".corp") ||
    host.endsWith(".intranet") ||
    host === "metadata.google.internal" ||
    host === "metadata.goog"
  ) {
    return true;
  }
  if (host.includes(":")) {
    return isPrivateOrBlockedIpv6(host);
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    return isPrivateOrReservedIpv4(
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    );
  }
  // Require at least one dot for public DNS names
  return !host.includes(".");
}

/**
 * Validate that an external URL (initial or redirect target) is strictly public HTTPS
 * on the default TLS port with no embedded credentials.
 */
export function assertSafeExternalUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpError(400, "Invalid Git repository URL", undefined, "invalid_url");
  }
  if (parsed.protocol !== "https:") {
    throw new HttpError(400, "Only https:// Git URLs are allowed", undefined, "invalid_url");
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new HttpError(
      400,
      "Only standard HTTPS port 443 is allowed for external Git URLs",
      undefined,
      "ssrf_blocked",
    );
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
    throw new HttpError(
      400,
      "Private or local repository hosts are not allowed",
      undefined,
      "ssrf_blocked",
    );
  }
  return parsed;
}

function sanitizeInferredSlug(raw: string, fallback: string, maxLen: number): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/\.md$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, maxLen)
    .replace(/[^a-z0-9]+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function normalizeOptionalBranch(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.length > 200 ||
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{") ||
    /[\0-\x1f\x7f\s~^:?*[\\]/.test(trimmed)
  ) {
    throw new HttpError(400, `Invalid branch "${raw}"`, undefined, "invalid_branch");
  }
  return trimmed;
}

function normalizeOptionalSubpath(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return undefined;
  if (trimmed.includes("\\") || /[\0-\x1f\x7f]/.test(trimmed)) {
    throw new HttpError(400, `Invalid subpath "${raw}"`, undefined, "invalid_subpath");
  }
  const rawSegments = trimmed.split("/");
  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    let seg: string;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      throw new HttpError(400, `Invalid subpath "${raw}"`, undefined, "invalid_subpath");
    }
    if (
      !seg ||
      seg === "." ||
      seg === ".." ||
      seg === ".git" ||
      seg.includes("/") ||
      seg.includes("\\") ||
      /[\0-\x1f\x7f]/.test(seg)
    ) {
      throw new HttpError(400, `Invalid subpath "${raw}"`, undefined, "invalid_subpath");
    }
    decodedSegments.push(seg);
  }
  return decodedSegments.join("/");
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
  if (trimmed.length > 2048 || /[\0-\x1f\x7f]/.test(trimmed)) {
    throw new HttpError(400, "Invalid Git repository URL", undefined, "invalid_url");
  }

  const maxSlugLen = params.allowRawSkillFile === true ? 64 : 32;
  let normalizedInput = trimmed;

  // Allow GitHub shorthand: `owner/repo` or `owner/repo/path/to/dir`
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalizedInput)) {
    if (/^github\.com\//i.test(normalizedInput) || /^gitlab\.com\//i.test(normalizedInput)) {
      normalizedInput = `https://${normalizedInput}`;
    } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/.*)?$/.test(normalizedInput)) {
      const parts = normalizedInput.split("/").filter(Boolean);
      const owner = parts[0] ?? "";
      const repo = parts[1] ?? "";
      if (owner === "." || owner === ".." || repo === "." || repo === "..") {
        throw new HttpError(400, "Invalid GitHub shorthand repository", undefined, "invalid_url");
      }
      const restRaw = parts.slice(2).join("/");
      const rest = restRaw ? normalizeOptionalSubpath(restRaw) : undefined;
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

  const parsed = assertSafeExternalUrl(normalizedInput);
  parsed.hash = "";
  for (const key of parsed.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEY_RE.test(key)) {
      throw new HttpError(
        400,
        "Pass credentials via the optional token field instead of query parameters",
        undefined,
        "invalid_url",
      );
    }
  }

  const explicitBranch = normalizeOptionalBranch(params.branch);
  const explicitSubpath = normalizeOptionalSubpath(params.subpath);

  // Raw single SKILL.md URL support (for skills import only)
  if (
    params.allowRawSkillFile === true &&
    parsed.hostname.toLowerCase() === "raw.githubusercontent.com" &&
    parsed.pathname.toLowerCase().endsWith(".md")
  ) {
    const segs = parsed.pathname.split("/").filter(Boolean);
    if (segs.length < 4) {
      throw new HttpError(400, "Invalid raw.githubusercontent.com skill URL", undefined, "invalid_url");
    }
    // Format: /<owner>/<repo>/<ref>/<...path>/<file>.md
    // When SKILL.md is at repo root (4 segments), infer from <repo> rather than <ref> ("main").
    const rawSlugSource =
      segs.length === 4 ? (segs[1] ?? "imported-skill") : (segs[segs.length - 2] ?? "imported-skill");
    const cleanDisplay = new URL(parsed.toString());
    cleanDisplay.search = "";
    return {
      kind: "raw-skill",
      cloneUrl: parsed.toString(),
      displayUrl: cleanDisplay.toString(),
      inferredName: sanitizeInferredSlug(rawSlugSource, "imported-skill", maxSlugLen),
    };
  }

  const pathParts = parsed.pathname.split("/").filter(Boolean);
  const hostLower = parsed.hostname.toLowerCase();

  // GitHub web URLs: /owner/repo, /owner/repo/tree/<branch>/<subpath>, /owner/repo/blob/<branch>/<path>
  if (hostLower === "github.com" && pathParts.length >= 2) {
    const owner = pathParts[0] ?? "";
    const repoRaw = (pathParts[1] ?? "").replace(/\.git$/i, "");
    if (!owner || !repoRaw || owner === "." || owner === ".." || repoRaw === "." || repoRaw === "..") {
      throw new HttpError(400, "Invalid GitHub repository path", undefined, "invalid_url");
    }
    const cloneUrl = `https://github.com/${owner}/${repoRaw}.git`;

    let urlBranch: string | undefined;
    let urlSubpath: string | undefined;

    if ((pathParts[2] === "tree" || pathParts[2] === "blob") && pathParts.length >= 4) {
      let candidateBranch = pathParts[3] ?? "";
      try {
        candidateBranch = decodeURIComponent(candidateBranch);
      } catch {
        throw new HttpError(400, `Invalid branch "${candidateBranch}"`, undefined, "invalid_branch");
      }
      if (candidateBranch && candidateBranch !== "HEAD") {
        urlBranch = normalizeOptionalBranch(candidateBranch);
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
      inferredName: sanitizeInferredSlug(lastPart, "imported", maxSlugLen),
      ...(finalBranch ? { branch: finalBranch } : {}),
      ...(finalSubpath ? { subpath: finalSubpath } : {}),
    };
  }

  if (pathParts.length === 0) {
    throw new HttpError(400, "Git repository URL must include a repository path", undefined, "invalid_url");
  }

  // GitLab web URLs (gitlab.com and self-hosted GitLab):
  // /<group>[/<subgroups>...]/<repo>/-/(tree|blob|raw)/<branch>[/<subpath>]
  const gitlabDashIdx = pathParts.indexOf("-");
  if (gitlabDashIdx >= 2 && pathParts.length > gitlabDashIdx + 2) {
    const mode = pathParts[gitlabDashIdx + 1];
    if (mode === "tree" || mode === "blob" || mode === "raw") {
      const projectParts = pathParts.slice(0, gitlabDashIdx);
      const repoRaw = (projectParts[projectParts.length - 1] ?? "").replace(/\.git$/i, "");
      if (!repoRaw || projectParts.some((seg) => seg === "." || seg === "..")) {
        throw new HttpError(400, "Invalid GitLab repository path", undefined, "invalid_url");
      }
      const normalizedProjectPath = [...projectParts.slice(0, -1), repoRaw].join("/");

      let candidateBranch = pathParts[gitlabDashIdx + 2] ?? "";
      try {
        candidateBranch = decodeURIComponent(candidateBranch);
      } catch {
        throw new HttpError(400, `Invalid branch "${candidateBranch}"`, undefined, "invalid_branch");
      }
      const urlBranch =
        candidateBranch && candidateBranch !== "HEAD"
          ? normalizeOptionalBranch(candidateBranch)
          : undefined;
      const restParts = pathParts.slice(gitlabDashIdx + 3);

      // Direct raw single-file SKILL.md on GitLab
      if (
        mode === "raw" &&
        params.allowRawSkillFile === true &&
        parsed.pathname.toLowerCase().endsWith(".md") &&
        restParts.length > 0
      ) {
        const rawSlugSource =
          restParts.length === 1 ? repoRaw : (restParts[restParts.length - 2] ?? repoRaw);
        const cleanDisplay = new URL(parsed.toString());
        cleanDisplay.search = "";
        return {
          kind: "raw-skill",
          cloneUrl: parsed.toString(),
          displayUrl: cleanDisplay.toString(),
          inferredName: sanitizeInferredSlug(rawSlugSource, "imported-skill", maxSlugLen),
        };
      }

      let urlSubpath: string | undefined;
      if ((mode === "blob" || mode === "raw") && restParts.length > 0) {
        const parentParts = restParts.slice(0, -1);
        urlSubpath =
          parentParts.length > 0 ? normalizeOptionalSubpath(parentParts.join("/")) : undefined;
      } else if (restParts.length > 0) {
        urlSubpath = normalizeOptionalSubpath(restParts.join("/"));
      }

      const finalSubpath = explicitSubpath ?? urlSubpath;
      const finalBranch = explicitBranch ?? urlBranch;
      const lastPart = finalSubpath ? (finalSubpath.split("/").pop() ?? repoRaw) : repoRaw;
      const cloneUrl = `${parsed.origin}/${normalizedProjectPath}.git`;
      const displayUrl = finalSubpath
        ? `${parsed.origin}/${normalizedProjectPath}/${finalSubpath}`
        : `${parsed.origin}/${normalizedProjectPath}`;
      return {
        kind: "git",
        cloneUrl,
        displayUrl,
        inferredName: sanitizeInferredSlug(lastPart, "imported", maxSlugLen),
        ...(finalBranch ? { branch: finalBranch } : {}),
        ...(finalSubpath ? { subpath: finalSubpath } : {}),
      };
    }
  }

  const repoSegment = (pathParts[pathParts.length - 1] ?? "imported").replace(/\.git$/i, "");
  const lastPart = explicitSubpath ? (explicitSubpath.split("/").pop() ?? repoSegment) : repoSegment;
  const cleanDisplay = new URL(parsed.toString());
  cleanDisplay.search = "";
  return {
    kind: "git",
    cloneUrl: parsed.toString(),
    displayUrl: cleanDisplay.toString(),
    inferredName: sanitizeInferredSlug(lastPart, "imported", maxSlugLen),
    ...(explicitBranch ? { branch: explicitBranch } : {}),
    ...(explicitSubpath ? { subpath: explicitSubpath } : {}),
  };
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

async function collectRequestBody(
  body: AsyncIterableIterator<Uint8Array> | undefined,
): Promise<Uint8Array | undefined> {
  if (!body) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    chunks.push(chunk);
    total += chunk.byteLength;
    if (total > MAX_IMPORT_TOTAL_BYTES) {
      throw new HttpError(400, "Git request payload exceeds maximum size", undefined, "import_too_large");
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readBoundedResponseBytes(
  res: Response,
  maxBytes: number,
  errorMessage: string,
  errorCode: string,
): Promise<Uint8Array> {
  const clHeader = res.headers.get("content-length");
  if (clHeader !== null) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpError(400, errorMessage, undefined, errorCode);
    }
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new HttpError(400, errorMessage, undefined, errorCode);
    }
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new HttpError(400, errorMessage, undefined, errorCode);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "authorization" || lower === "cookie" || lower === "proxy-authorization") {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

function createBoundedBodyIterator(
  res: Response,
  budget: { remainingBytes: number },
): AsyncIterableIterator<Uint8Array> {
  if (!res.body || typeof res.body.getReader !== "function") {
    let consumed = false;
    return {
      async next() {
        if (consumed) return { done: true, value: undefined };
        consumed = true;
        const buf = new Uint8Array(await res.arrayBuffer());
        budget.remainingBytes -= buf.byteLength;
        if (budget.remainingBytes < 0) {
          throw new HttpError(
            400,
            `Remote Git response exceeds maximum size of ${MAX_EXTERNAL_HTTP_BYTES} bytes`,
            undefined,
            "import_too_large",
          );
        }
        return { done: false, value: buf };
      },
      async return() {
        consumed = true;
        return { done: true, value: undefined };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }

  const reader = res.body.getReader();
  return {
    async next() {
      const { value, done } = await reader.read();
      if (done) {
        reader.releaseLock();
        return { done: true, value: undefined };
      }
      if (value) {
        budget.remainingBytes -= value.byteLength;
        if (budget.remainingBytes < 0) {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
          throw new HttpError(
            400,
            `Remote Git response exceeds maximum size of ${MAX_EXTERNAL_HTTP_BYTES} bytes`,
            undefined,
            "import_too_large",
          );
        }
      }
      return { done: false, value: value ?? new Uint8Array(0) };
    },
    async return() {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
      return { done: true, value: undefined };
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

/**
 * SSRF-hardened `isomorphic-git` HTTP client for untrusted external remotes:
 * - Validates initial URL and EVERY redirect hop (`redirect: "manual"`, max 5 hops)
 * - Strips Authorization / Cookie headers on cross-origin redirects
 * - Enforces request timeouts and a cumulative response byte budget to prevent tarpits & OOM
 */
export function createSafeExternalGitHttpClient(options?: {
  readonly fetchImpl?: ExternalFetchImpl;
  readonly maxTotalResponseBytes?: number;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly allowUnsafeUrlsForTest?: boolean;
}): HttpClient {
  const fetchFn: ExternalFetchImpl = options?.fetchImpl ?? ((input, init) => fetch(input, init));
  const maxBytes = options?.maxTotalResponseBytes ?? MAX_EXTERNAL_HTTP_BYTES;
  const timeoutMs = options?.timeoutMs ?? EXTERNAL_FETCH_TIMEOUT_MS;
  const maxRedirects = options?.maxRedirects ?? MAX_EXTERNAL_REDIRECTS;
  const allowUnsafe = options?.allowUnsafeUrlsForTest === true;
  const budget = { remainingBytes: maxBytes };

  return {
    async request(req: GitHttpRequest): Promise<GitHttpResponse> {
      const validateUrl = (target: string): URL =>
        allowUnsafe ? new URL(target) : assertSafeExternalUrl(target);

      let currentUrl = validateUrl(req.url);
      let currentMethod = (req.method ?? "GET").toUpperCase();
      let currentHeaders: Record<string, string> = { ...(req.headers ?? {}) };
      let requestBody = await collectRequestBody(req.body);

      for (let hop = 0; hop <= maxRedirects; hop++) {
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal =
          req.signal && typeof AbortSignal.any === "function"
            ? AbortSignal.any([req.signal, timeoutSignal])
            : (req.signal ?? timeoutSignal);

        const res = await fetchFn(currentUrl.toString(), {
          method: currentMethod,
          headers: currentHeaders,
          ...(requestBody && currentMethod !== "GET" && currentMethod !== "HEAD"
            ? { body: requestBody as unknown as BodyInit }
            : {}),
          redirect: "manual",
          signal,
        });

        const isRedirect =
          res.status === 301 ||
          res.status === 302 ||
          res.status === 303 ||
          res.status === 307 ||
          res.status === 308;

        if (isRedirect) {
          const location = res.headers.get("location");
          if (res.body && typeof res.body.cancel === "function") {
            await res.body.cancel().catch(() => undefined);
          }
          if (!location) {
            throw new HttpError(400, "Remote Git server returned redirect without Location header", undefined, "git_import_failed");
          }
          if (hop === maxRedirects) {
            throw new HttpError(400, "Too many redirects from remote Git server", undefined, "git_import_failed");
          }
          const resolvedNext = new URL(location, currentUrl);
          const validatedNext = validateUrl(resolvedNext.toString());
          if (validatedNext.origin !== currentUrl.origin) {
            currentHeaders = stripSensitiveHeaders(currentHeaders);
          }
          if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === "POST")) {
            currentMethod = "GET";
            requestBody = undefined;
          }
          currentUrl = validatedNext;
          continue;
        }

        const clHeader = res.headers.get("content-length");
        if (clHeader !== null) {
          const declared = Number(clHeader);
          if (Number.isFinite(declared) && declared > budget.remainingBytes) {
            if (res.body && typeof res.body.cancel === "function") {
              await res.body.cancel().catch(() => undefined);
            }
            throw new HttpError(
              400,
              `Remote Git response exceeds maximum size of ${maxBytes} bytes`,
              undefined,
              "import_too_large",
            );
          }
        }

        const resHeaders: Record<string, string> = {};
        res.headers.forEach((value, key) => {
          resHeaders[key] = value;
        });

        return {
          url: currentUrl.toString(),
          method: currentMethod,
          statusCode: res.status,
          statusMessage: res.statusText,
          headers: resHeaders,
          body: createBoundedBodyIterator(res, budget),
        };
      }

      throw new HttpError(400, "Too many redirects from remote Git server", undefined, "git_import_failed");
    },
  };
}

function extractEmbeddedHttpError(err: unknown): HttpError | null {
  if (err instanceof HttpError) return err;
  if (err && typeof err === "object" && "cause" in err && err.cause instanceof HttpError) {
    return err.cause;
  }
  return null;
}

/**
 * Walk a Git tree object directly from the object database (no working-tree checkout),
 * cleanly skipping symlinks (`120000`) and gitlinks/submodules (`160000`), enforcing
 * depth, file-count, per-file byte, and total byte caps, and scanning ALL file bytes.
 */
async function extractTreeFilesFromGitDb(params: {
  readonly fs: MemoryFS;
  readonly dir: string;
  readonly commitOid: string;
  readonly subpath?: string;
  readonly maxFiles?: number;
  readonly maxTreeEntriesVisited?: number;
}): Promise<ImportedFileEntry[]> {
  const { fs, dir, commitOid, subpath } = params;
  const maxFiles = params.maxFiles ?? MAX_IMPORT_FILES;
  const maxTreeEntriesVisited = params.maxTreeEntriesVisited ?? MAX_TREE_ENTRIES_VISITED;
  const commit = await git.readCommit({ fs, dir, oid: commitOid });
  let rootTreeOid = commit.commit.tree;

  if (subpath) {
    const segments = subpath.split("/");
    for (const seg of segments) {
      const { tree } = await git.readTree({ fs, dir, oid: rootTreeOid });
      const match = tree.find((entry) => entry.path === seg);
      if (!match || match.type !== "tree") {
        throw new HttpError(
          400,
          `Subpath "${subpath}" not found or empty in repository`,
          undefined,
          "empty_import",
        );
      }
      rootTreeOid = match.oid;
    }
  }

  const entries: ImportedFileEntry[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;
  let visitedEntries = 0;

  async function walkTree(treeOid: string, relPrefix: string, depth: number): Promise<void> {
    if (depth > MAX_TREE_DEPTH) {
      throw new HttpError(400, "Repository directory nesting exceeds maximum depth", undefined, "import_too_large");
    }
    const { tree } = await git.readTree({ fs, dir, oid: treeOid });
    const sorted = [...tree].sort((a, b) => a.path.localeCompare(b.path));

    for (const item of sorted) {
      visitedEntries += 1;
      if (visitedEntries > maxTreeEntriesVisited) {
        throw new HttpError(
          400,
          `Repository tree exceeds maximum of ${maxTreeEntriesVisited} entries`,
          undefined,
          "import_too_many_files",
        );
      }
      // Skip symlinks (mode 120000) and submodules/gitlinks (type commit / mode 160000)
      if (item.mode === "120000" || item.type === "commit" || item.mode === "160000") {
        continue;
      }
      if (item.path === ".git" || item.path === "." || item.path === "..") {
        throw new HttpError(
          400,
          `Repository contains unsafe path entry "${item.path}"`,
          undefined,
          "invalid_path",
        );
      }
      const relPath = relPrefix ? `${relPrefix}/${item.path}` : item.path;
      if (item.type === "tree") {
        await walkTree(item.oid, relPath, depth + 1);
        continue;
      }
      if (item.type !== "blob") continue;

      const normalized = normalizeRepoRelativePath(relPath);
      if (seenPaths.has(normalized)) {
        throw new HttpError(
          400,
          `Repository contains duplicate path "${normalized}"`,
          undefined,
          "invalid_path",
        );
      }
      seenPaths.add(normalized);

      if (entries.length >= maxFiles) {
        throw new HttpError(
          400,
          `Import exceeds maximum of ${maxFiles} files`,
          undefined,
          "import_too_many_files",
        );
      }

      const { blob } = await git.readBlob({ fs, dir, oid: item.oid });
      if (blob.byteLength > MAX_IMPORT_FILE_BYTES) {
        throw new HttpError(
          400,
          `Imported file "${normalized}" exceeds maximum size of ${MAX_IMPORT_FILE_BYTES} bytes`,
          undefined,
          "file_too_large",
        );
      }
      totalBytes += blob.byteLength;
      if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
        throw new HttpError(
          400,
          `Total imported size exceeds maximum of ${MAX_IMPORT_TOTAL_BYTES} bytes`,
          undefined,
          "import_too_large",
        );
      }

      // Always lossy-decode ALL bytes for secret scanning (including binary/NUL-prefixed blobs)
      // so secrets cannot bypass scanning by prepending a NUL byte.
      entries.push({
        path: normalized,
        bytes: blob,
        scanText: lossyDecoder.decode(blob),
        executable: item.mode === "100755",
      });
    }
  }

  await walkTree(rootTreeOid, "", 0);
  if (entries.length === 0) {
    throw new HttpError(
      400,
      subpath
        ? `Subpath "${subpath}" contains no regular files to import`
        : "No regular files found to import",
      undefined,
      "empty_import",
    );
  }
  return entries;
}

/**
 * Shallow-clone an external HTTPS Git repository into MemoryFS (`noCheckout: true`)
 * and extract validated, size-checked files directly from the Git tree object database.
 *
 * The optional `token` is used strictly in memory for this single HTTP fetch
 * and is never logged, persisted, or forwarded across cross-origin redirects.
 */
export async function cloneExternalGitFiles(params: {
  readonly source: ParsedExternalGitSource;
  readonly token?: string;
  readonly authUsername?: string;
  readonly httpClient?: HttpClient;
  readonly fetchImpl?: ExternalFetchImpl;
  readonly limits?: {
    readonly maxFiles?: number;
    readonly maxTreeEntriesVisited?: number;
  };
}): Promise<ImportedGitTree> {
  const { source, token } = params;
  const cleanToken = token?.trim();

  if (source.kind === "raw-skill") {
    const fetchFn: ExternalFetchImpl = params.fetchImpl ?? ((input, init) => fetch(input, init));
    const headers: Record<string, string> = { "User-Agent": "mcpfs-git-import" };
    if (cleanToken) headers.Authorization = `Bearer ${cleanToken}`;
    const res = await fetchFn(source.cloneUrl, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) {
      throw new HttpError(
        502,
        `Skill file URL returned unexpected redirect (HTTP ${res.status})`,
        undefined,
        "git_import_redirect_blocked",
      );
    }
    if (!res.ok) {
      throw new HttpError(
        res.status === 404 ? 404 : 502,
        `Failed to fetch skill file (HTTP ${res.status})`,
        undefined,
        "git_import_failed",
      );
    }
    const bytes = await readBoundedResponseBytes(
      res,
      MAX_IMPORT_FILE_BYTES,
      `Imported skill file exceeds maximum size of ${MAX_IMPORT_FILE_BYTES} bytes`,
      "file_too_large",
    );
    if (bytes.byteLength === 0) {
      throw new HttpError(400, "Imported skill file is empty", undefined, "empty_import");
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
  const httpClient =
    params.httpClient ??
    createSafeExternalGitHttpClient({
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
    });

  try {
    await git.clone({
      fs,
      http: httpClient,
      dir,
      url: source.cloneUrl,
      depth: 1,
      singleBranch: true,
      noTags: true,
      noCheckout: true,
      ...(source.branch ? { ref: source.branch } : {}),
      ...(cleanToken
        ? {
            onAuth: () => {
              let defaultUser = "x-access-token";
              try {
                const host = new URL(source.cloneUrl).hostname.toLowerCase();
                if (host === "gitlab.com" || host.startsWith("gitlab.")) {
                  defaultUser = "oauth2";
                }
              } catch {
                // ignore
              }
              return {
                username: params.authUsername ?? defaultUser,
                password: cleanToken,
              };
            },
          }
        : {}),
    });
  } catch (err) {
    const embedded = extractEmbeddedHttpError(err);
    if (embedded) throw embedded;
    throw new HttpError(
      400,
      `Git import failed: ${formatExternalGitError(err)}`,
      undefined,
      "git_import_failed",
    );
  }

  let sourceCommit: string;
  try {
    sourceCommit = await git.resolveRef({ fs, dir, ref: "HEAD" });
  } catch {
    throw new HttpError(
      400,
      "Source repository has no commits on the selected branch",
      undefined,
      "empty_repo",
    );
  }

  const entries = await extractTreeFilesFromGitDb({
    fs,
    dir,
    commitOid: sourceCommit,
    ...(source.subpath ? { subpath: source.subpath } : {}),
    ...(params.limits?.maxFiles !== undefined ? { maxFiles: params.limits.maxFiles } : {}),
    ...(params.limits?.maxTreeEntriesVisited !== undefined
      ? { maxTreeEntriesVisited: params.limits.maxTreeEntriesVisited }
      : {}),
  });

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

function encodeRfc3986Password(raw: string): string {
  if (/[\0-\x1f\x7f]/.test(raw)) {
    throw new HttpError(400, "Invalid token characters", undefined, "invalid_token");
  }
  return encodeURIComponent(raw).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Build a safe HTTPS source URL for native `env.ARTIFACTS.import()`.
 * Validates the target URL against SSRF rules first and, when an access token is
 * supplied, embeds RFC-3986-encoded credentials strictly for the Artifacts import
 * call (Cloudflare Artifacts strips credentials and never persists them in repo
 * metadata or Git config).
 */
export function buildArtifactsImportSourceUrl(params: {
  readonly cloneUrl: string;
  readonly token?: string;
  readonly authUsername?: string;
}): string {
  const safe = assertSafeExternalUrl(params.cloneUrl);
  const cleanToken = params.token?.trim();
  if (!cleanToken) {
    return safe.toString();
  }
  let defaultUser = "x-access-token";
  const host = safe.hostname.toLowerCase();
  if (host === "gitlab.com" || host.startsWith("gitlab.")) {
    defaultUser = "oauth2";
  }
  const authed = new URL(safe.toString());
  authed.username = params.authUsername?.trim() || defaultUser;
  authed.password = encodeRfc3986Password(cleanToken);
  return authed.toString();
}

/**
 * Build a standard HTTPS Git clone URL and shell-safe command using an ephemeral scoped Artifacts token.
 */
export function buildWorkspaceCloneCommand(params: {
  readonly remote: string;
  readonly token: string;
  readonly workspace: string;
}): { readonly cloneUrl: string; readonly cloneCommand: string } {
  const workspace = parseWorkspaceName(params.workspace);
  const parsed = new URL(params.remote);
  parsed.username = "x";
  parsed.password = encodeRfc3986Password(params.token);
  const cloneUrl = parsed.toString();
  return {
    cloneUrl,
    cloneCommand: `git clone ${cloneUrl} ${workspace}`,
  };
}
