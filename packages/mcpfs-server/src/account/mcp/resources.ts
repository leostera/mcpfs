/**
 * MCP Resources (`resources/*`) and Final SEP-2640 Skills Extension
 * (`io.modelcontextprotocol/skills`: `skills/list`, `skills/get`, `resources/directory/read`)
 * served over `POST /mcp` from the user's cloud-synced Artifacts Git repositories.
 */

import {
  isSkillPathAllowed,
  isWorkspaceAllowed,
} from "../../auth.js";
import {
  isRecord,
  normalizeRepoRelativePath,
  parseWorkspaceName,
  type ListWorkspacesOptions,
  type RepoFileAction,
  type RepoFileActionResult,
  type RepoFileEntry,
  type RepoFileReadResult,
  type SkillSummary,
  type SkillsListResult,
  type WorkspaceRepoInfo,
  type WorkspaceTreeResult,
} from "../../types.js";

export const MCP_RESOURCE_NOT_FOUND_CODE = -32002;
export const MCP_PRECONDITION_FAILED_CODE = -32010;
export const MCP_OPERATION_NOT_SUPPORTED_CODE = -32011;
export const MCP_INVALID_PARAMS_CODE = -32602;
export const MCP_INTERNAL_ERROR_CODE = -32603;

export const RESOURCE_OPS_EXTENSION_ID = "io.modelcontextprotocol/resource-operations";
export const RESOURCE_REVISION_META_KEY = "io.modelcontextprotocol/resource-revision";

export const MCP_RESOURCES_PAGE_SIZE = 50;
export const MCP_RESOURCES_TTL_MS = 60_000;
export const MCP_SKILLS_TTL_MS = 60_000;
const WORKSPACE_FETCH_CONCURRENCY = 4;
const MAX_URI_LENGTH = 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export class McpJsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "McpJsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export interface McpResourcesDoResult<T> {
  readonly ok: boolean;
  readonly value?: T;
  readonly status?: number;
  readonly error?: string;
  readonly errorCode?: string;
}

export interface McpResourcesAccountStub {
  listWorkspaces(
    userId: string,
    options?: ListWorkspacesOptions,
  ): Promise<
    | { readonly ok: true; readonly value: WorkspaceRepoInfo[] }
    | {
        readonly ok: false;
        readonly status: number;
        readonly error: string;
        readonly errorCode?: string;
        readonly extra?: Record<string, unknown>;
      }
  >;
  repoFiles(
    userId: string,
    action: RepoFileAction,
    selfOrigin: string,
  ): Promise<
    | { readonly ok: true; readonly value: RepoFileActionResult }
    | {
        readonly ok: false;
        readonly status: number;
        readonly error: string;
        readonly errorCode?: string;
        readonly extra?: Record<string, unknown>;
      }
  >;
}

export interface McpResourcesAuthContext {
  readonly userId: string;
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
  readonly stub: McpResourcesAccountStub;
}

export interface McpResourceAnnotations {
  readonly lastModified?: string;
}

export interface McpResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly annotations?: McpResourceAnnotations;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

export interface McpResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export type McpResourceContents =
  | {
      readonly uri: string;
      readonly mimeType?: string;
      readonly text: string;
      readonly _meta?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly uri: string;
      readonly mimeType?: string;
      readonly blob: string;
      readonly _meta?: Readonly<Record<string, unknown>>;
    };

export interface McpSkillResource {
  readonly uri: string;
  readonly digest: string;
  readonly size: number;
}

export interface McpSkillFrontmatter {
  readonly name: string;
  readonly description: string;
  readonly [key: string]: unknown;
}

export interface McpSkillEntry {
  readonly uri: string;
  readonly frontmatter: McpSkillFrontmatter;
  readonly resources: readonly McpSkillResource[] | "dynamic";
}

export interface McpResourcesListResult {
  readonly resultType: "complete";
  readonly resources: readonly McpResource[];
  readonly nextCursor?: string;
  readonly ttlMs: number;
  readonly cacheScope: "private";
}

export interface McpResourceTemplatesListResult {
  readonly resultType: "complete";
  readonly resourceTemplates: readonly McpResourceTemplate[];
  readonly ttlMs: number;
  readonly cacheScope: "private";
}

export interface McpResourceReadResult {
  readonly resultType: "complete";
  readonly contents: readonly McpResourceContents[];
  readonly ttlMs: number;
  readonly cacheScope: "private";
}

export interface McpDirectoryReadResult {
  readonly resultType: "complete";
  readonly resources: readonly McpResource[];
  readonly nextCursor?: string;
  readonly ttlMs: number;
  readonly cacheScope: "private";
}

export interface McpSkillsListResult {
  readonly resultType: "complete";
  readonly skills: readonly McpSkillEntry[];
  readonly nextCursor?: string;
  readonly ttlMs: number;
  readonly cacheScope: "private";
}

export interface McpSkillGetResult {
  readonly resultType: "complete";
  readonly skill: McpSkillEntry;
  readonly ttlMs: number;
  readonly cacheScope: "private";
}

export type ParsedFileResourceUri =
  | { readonly scope: "skills"; readonly path: string; readonly canonicalUri: string }
  | {
      readonly scope: "workspace";
      readonly workspace: string;
      readonly path: string;
      readonly canonicalUri: string;
    };

export type ParsedDirectoryResourceUri =
  | { readonly kind: "root"; readonly canonicalUri: "file:///" }
  | { readonly kind: "skills"; readonly subpath: string; readonly canonicalUri: string }
  | { readonly kind: "workspaces_root"; readonly canonicalUri: "file:///workspaces" }
  | {
      readonly kind: "workspace";
      readonly workspace: string;
      readonly subpath: string;
      readonly canonicalUri: string;
    };

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".mdx": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
  ".jsonc": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "text/typescript",
  ".mts": "text/typescript",
  ".cts": "text/typescript",
  ".tsx": "text/typescript",
  ".jsx": "text/jsx",
  ".py": "text/x-python",
  ".sh": "text/x-shellscript",
  ".bash": "text/x-shellscript",
  ".zsh": "text/x-shellscript",
  ".rs": "text/x-rust",
  ".go": "text/x-go",
  ".sql": "application/sql",
  ".csv": "text/csv",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".zip": "application/zip",
  ".gz": "application/gzip",
};

export function inferMimeType(relPath: string, isBinary: boolean): string {
  const base = basename(relPath).toLowerCase();
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0) {
    const ext = base.slice(dotIdx);
    const mapped = MIME_BY_EXTENSION[ext];
    if (mapped) return mapped;
  }
  return isBinary ? "application/octet-stream" : "text/plain";
}

export function encodeFileUri(prefix: string, relPath?: string): string {
  const segments = [
    ...prefix.split("/").filter(Boolean),
    ...(relPath ? relPath.split("/").filter(Boolean) : []),
  ];
  if (segments.length === 0) return "file:///";
  return `file:///${segments.map((seg) => encodeURIComponent(seg)).join("/")}`;
}

export function parseFileResourceUri(rawUri: unknown): ParsedFileResourceUri {
  const segments = parseAndValidateFileUriSegments(rawUri, { allowTrailingSlash: false });
  const root = segments[0];

  if (root === "skills") {
    if (segments.length < 2) {
      throw new McpJsonRpcError(
        MCP_INVALID_PARAMS_CODE,
        "URI refers to a directory; use resources/directory/read",
      );
    }
    const relPath = validateRepoPath(segments.slice(1).join("/"));
    return {
      scope: "skills",
      path: relPath,
      canonicalUri: encodeFileUri("skills", relPath),
    };
  }

  if (root === "workspaces") {
    if (segments.length < 3) {
      throw new McpJsonRpcError(
        MCP_INVALID_PARAMS_CODE,
        "URI refers to a directory; use resources/directory/read",
      );
    }
    const workspace = validateWorkspaceSegment(segments[1] ?? "");
    const relPath = validateRepoPath(segments.slice(2).join("/"));
    return {
      scope: "workspace",
      workspace,
      path: relPath,
      canonicalUri: encodeFileUri(`workspaces/${workspace}`, relPath),
    };
  }

  throw new McpJsonRpcError(
    MCP_INVALID_PARAMS_CODE,
    "Unsupported resource URI root (expected file:///skills/... or file:///workspaces/<name>/...)",
  );
}

export function parseDirectoryResourceUri(rawUri: unknown): ParsedDirectoryResourceUri {
  const segments = parseAndValidateFileUriSegments(rawUri, { allowTrailingSlash: true });
  if (segments.length === 0) {
    return { kind: "root", canonicalUri: "file:///" };
  }

  const root = segments[0];
  if (root === "skills") {
    if (segments.length === 1) {
      return { kind: "skills", subpath: "", canonicalUri: "file:///skills" };
    }
    const subpath = validateRepoPath(segments.slice(1).join("/"));
    return {
      kind: "skills",
      subpath,
      canonicalUri: encodeFileUri("skills", subpath),
    };
  }

  if (root === "workspaces") {
    if (segments.length === 1) {
      return { kind: "workspaces_root", canonicalUri: "file:///workspaces" };
    }
    const workspace = validateWorkspaceSegment(segments[1] ?? "");
    if (segments.length === 2) {
      return {
        kind: "workspace",
        workspace,
        subpath: "",
        canonicalUri: encodeFileUri(`workspaces/${workspace}`),
      };
    }
    const subpath = validateRepoPath(segments.slice(2).join("/"));
    return {
      kind: "workspace",
      workspace,
      subpath,
      canonicalUri: encodeFileUri(`workspaces/${workspace}`, subpath),
    };
  }

  throw new McpJsonRpcError(
    MCP_INVALID_PARAMS_CODE,
    "Unsupported directory URI root (expected file:///, file:///skills, or file:///workspaces)",
  );
}

function parseAndValidateFileUriSegments(
  rawUri: unknown,
  options: { readonly allowTrailingSlash: boolean },
): string[] {
  if (typeof rawUri !== "string") {
    throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, "Parameter 'uri' must be a non-empty string");
  }
  const uri = rawUri.trim();
  if (!uri || uri.length > MAX_URI_LENGTH) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      `Parameter 'uri' must be 1..${MAX_URI_LENGTH} characters`,
    );
  }
  if (/[\0-\x1f\x7f]/.test(uri) || uri.includes("\\")) {
    throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, "URI contains forbidden characters");
  }
  if (!uri.startsWith("file:///")) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      "URI must use the file:/// scheme with an empty authority",
    );
  }
  if (uri.includes("?") || uri.includes("#")) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      "Resource URI must not contain query parameters or fragments",
    );
  }

  const rawTail = uri.slice("file:///".length);
  if (rawTail.length === 0) {
    if (!options.allowTrailingSlash) {
      throw new McpJsonRpcError(
        MCP_INVALID_PARAMS_CODE,
        "URI refers to root directory; expected file:///skills/... or file:///workspaces/<name>/...",
      );
    }
    return [];
  }

  const normalizedTail =
    options.allowTrailingSlash && rawTail.endsWith("/") && !rawTail.endsWith("//")
      ? rawTail.slice(0, -1)
      : rawTail;

  if (normalizedTail.endsWith("/")) {
    throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, "URI must not contain trailing or empty segments");
  }

  // Reject encoded path separators, backslashes, or null/control bytes before decoding.
  if (/%(?:0[0-9a-f]|1[0-9a-f]|2f|5c|7f)/i.test(normalizedTail)) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      "URI contains forbidden percent-encoded characters",
    );
  }

  const rawSegments = normalizedTail.split("/");
  const decoded: string[] = [];
  for (const rawSeg of rawSegments) {
    if (!rawSeg) {
      throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, "URI must not contain empty path segments");
    }
    let seg: string;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, "URI contains malformed percent-encoding");
    }
    if (
      !seg ||
      seg === "." ||
      seg === ".." ||
      seg.toLowerCase() === ".git" ||
      seg.includes("/") ||
      seg.includes("\\") ||
      /[\0-\x1f\x7f]/.test(seg)
    ) {
      throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, "URI contains forbidden path segment");
    }
    decoded.push(seg);
  }
  return decoded;
}

function validateRepoPath(relPath: string): string {
  try {
    return normalizeRepoRelativePath(relPath);
  } catch (err) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      err instanceof Error ? err.message : "Invalid resource path",
    );
  }
}

function validateWorkspaceSegment(rawWorkspace: string): string {
  try {
    return parseWorkspaceName(rawWorkspace);
  } catch (err) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      err instanceof Error ? err.message : "Invalid workspace name",
    );
  }
}

export function encodePageCursor(offset: number): string {
  const json = JSON.stringify({ v: 1, o: offset });
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodePageCursor(rawCursor: unknown): number {
  if (rawCursor === undefined) return 0;
  if (typeof rawCursor !== "string" || rawCursor.length === 0 || rawCursor.length > 128) {
    throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, "Invalid pagination cursor");
  }
  if (!/^[A-Za-z0-9_-]+$/.test(rawCursor)) {
    throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, "Invalid pagination cursor");
  }
  const padded = rawCursor.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (rawCursor.length % 4)) % 4);
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(padded));
  } catch {
    throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, "Invalid pagination cursor");
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.o !== "number" ||
    !Number.isInteger(parsed.o) ||
    parsed.o < 0 ||
    parsed.o > 1_000_000
  ) {
    throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, "Invalid pagination cursor");
  }
  return parsed.o;
}

function paginateItems<T>(
  items: readonly T[],
  rawCursor: unknown,
  pageSize = MCP_RESOURCES_PAGE_SIZE,
): { readonly page: readonly T[]; readonly nextCursor?: string } {
  const offset = decodePageCursor(rawCursor);
  if (offset > 0 && offset > items.length) {
    throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, "Pagination cursor out of range");
  }
  const page = items.slice(offset, offset + pageSize);
  const nextOffset = offset + page.length;
  return nextOffset < items.length
    ? { page, nextCursor: encodePageCursor(nextOffset) }
    : { page };
}

export async function handleResourcesList(
  params: Record<string, unknown>,
  url: URL,
  auth: McpResourcesAuthContext,
  pageSize = MCP_RESOURCES_PAGE_SIZE,
): Promise<McpResourcesListResult> {
  // Validate cursor before touching Artifacts repos.
  decodePageCursor(params.cursor);

  const [skillsRepo, allWorkspaces] = await Promise.all([
    fetchSkillsRepoList(auth, url.origin),
    fetchWorkspaceList(auth, { includeTokens: false, includeSummaries: false }),
  ]);

  const workspaces =
    auth.allowedWorkspaces !== undefined
      ? allWorkspaces.filter((ws) => isWorkspaceAllowed(auth.allowedWorkspaces, ws.name))
      : allWorkspaces;

  const sortedWorkspaces = [...workspaces].sort((a, b) => compareLex(a.name, b.name));
  const workspaceTrees = await mapWithConcurrency(
    sortedWorkspaces,
    WORKSPACE_FETCH_CONCURRENCY,
    async (ws) => {
      const res = await auth.stub.repoFiles(
        auth.userId,
        { scope: "workspace", workspace: ws.name, op: "tree" },
        url.origin,
      );
      if (!res.ok) {
        if (res.status === 404) return null;
        throw mapRepoFailure(res.status, res.error);
      }
      return {
        ws,
        tree: assertWorkspaceTreeResult(res.value),
      };
    },
  );

  const skillMetaByEntry = new Map<string, McpSkillFrontmatter>();
  for (const skill of skillsRepo.skills) {
    const valid = extractValidSkillFrontmatter(skill);
    if (valid) {
      skillMetaByEntry.set(skill.entryPath, valid);
    }
  }

  const allResources: McpResource[] = [];
  const skillsLastModified = formatCommitTimestamp(skillsRepo.commits[0]?.timestamp);

  for (const file of sortFiles(skillsRepo.files)) {
    if (isHiddenPlaceholder(file.path)) continue;
    if (!isSkillPathAllowed(auth.allowedSkills, file.path)) continue;
    const skillMeta = skillMetaByEntry.get(file.path);
    allResources.push(
      buildFileResource({
        uri: encodeFileUri("skills", file.path),
        file,
        nameOverride: skillMeta?.name,
        description: skillMeta?.description,
        lastModified: skillsLastModified,
      }),
    );
  }

  for (const item of workspaceTrees) {
    if (!item) continue;
    const wsLastModified = formatCommitTimestamp(
      item.tree.commits[0]?.timestamp ?? item.ws.lastCommit?.timestamp,
    );
    for (const file of sortFiles(item.tree.files)) {
      if (isHiddenPlaceholder(file.path)) continue;
      allResources.push(
        buildFileResource({
          uri: encodeFileUri(`workspaces/${item.ws.name}`, file.path),
          file,
          lastModified: wsLastModified,
        }),
      );
    }
  }

  const { page, nextCursor } = paginateItems(allResources, params.cursor, pageSize);
  return {
    resultType: "complete",
    resources: page,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ttlMs: MCP_RESOURCES_TTL_MS,
    cacheScope: "private",
  };
}

export function handleResourcesTemplatesList(): McpResourceTemplatesListResult {
  return {
    resultType: "complete",
    resourceTemplates: [
      {
        uriTemplate: "file:///skills/{+path}",
        name: "Skills Repository Files",
        description: "Read SKILL.md instructions and supporting files in the user's cloud-synced skills repository.",
      },
      {
        uriTemplate: "file:///workspaces/{workspace}/{+path}",
        name: "Workspace Files",
        description: "Read files inside a user's cloud-synced Git workspace repository.",
      },
    ],
    ttlMs: 300_000,
    cacheScope: "private",
  };
}

export async function handleResourcesRead(
  params: Record<string, unknown>,
  url: URL,
  auth: McpResourcesAuthContext,
): Promise<McpResourceReadResult> {
  const target = parseFileResourceUri(params.uri);
  if (target.scope === "skills" && !isSkillPathAllowed(auth.allowedSkills, target.path)) {
    throw new McpJsonRpcError(
      MCP_RESOURCE_NOT_FOUND_CODE,
      `Resource not accessible: ${target.canonicalUri}`,
      { uri: target.canonicalUri },
    );
  }
  if (target.scope === "workspace" && !isWorkspaceAllowed(auth.allowedWorkspaces, target.workspace)) {
    throw new McpJsonRpcError(
      MCP_RESOURCE_NOT_FOUND_CODE,
      `Resource not accessible: ${target.canonicalUri}`,
      { uri: target.canonicalUri },
    );
  }
  const action: RepoFileAction =
    target.scope === "skills"
      ? { scope: "skills", op: "read", path: target.path }
      : { scope: "workspace", workspace: target.workspace, op: "read", path: target.path };

  const res = await auth.stub.repoFiles(auth.userId, action, url.origin);
  if (!res.ok) {
    if (res.status === 404) {
      throw new McpJsonRpcError(
        MCP_RESOURCE_NOT_FOUND_CODE,
        `Resource not found: ${target.canonicalUri}`,
        { uri: target.canonicalUri },
      );
    }
    throw mapRepoFailure(res.status, res.error);
  }

  const file = assertRepoFileReadResult(res.value);
  const mimeType = inferMimeType(file.path, file.isBinary);
  const revisionMeta =
    typeof file.sha256 === "string" && SHA256_HEX_RE.test(file.sha256)
      ? { _meta: { [RESOURCE_REVISION_META_KEY]: `sha256:${file.sha256}` } }
      : {};

  let contentItem: McpResourceContents;
  if (!file.isBinary && file.content !== null) {
    contentItem = {
      uri: target.canonicalUri,
      mimeType,
      text: file.content,
      ...revisionMeta,
    };
  } else if (typeof file.blobBase64 === "string") {
    contentItem = {
      uri: target.canonicalUri,
      mimeType,
      blob: file.blobBase64,
      ...revisionMeta,
    };
  } else {
    throw new McpJsonRpcError(
      MCP_INTERNAL_ERROR_CODE,
      `Binary resource "${target.canonicalUri}" exceeds readable size limit or has no encoded content`,
    );
  }

  return {
    resultType: "complete",
    contents: [contentItem],
    ttlMs: MCP_RESOURCES_TTL_MS,
    cacheScope: "private",
  };
}

export async function handleResourcesDirectoryRead(
  params: Record<string, unknown>,
  url: URL,
  auth: McpResourcesAuthContext,
  pageSize = MCP_RESOURCES_PAGE_SIZE,
): Promise<McpDirectoryReadResult> {
  decodePageCursor(params.cursor);
  let target: ParsedDirectoryResourceUri;
  try {
    target = parseDirectoryResourceUri(params.uri);
  } catch (err) {
    if (err instanceof McpJsonRpcError && err.code === MCP_INVALID_PARAMS_CODE && err.data === undefined) {
      const rawUri = typeof params.uri === "string" ? params.uri : "";
      throw new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, err.message, {
        uri: rawUri,
        reason: "invalidUri",
      });
    }
    throw err;
  }

  let entries: McpResource[];
  if (target.kind === "root") {
    entries = [
      { uri: "file:///skills", name: "skills", mimeType: "inode/directory" },
      { uri: "file:///workspaces", name: "workspaces", mimeType: "inode/directory" },
    ];
  } else if (target.kind === "workspaces_root") {
    const workspaces = (
      await fetchWorkspaceList(auth, { includeTokens: false, includeSummaries: true })
    ).filter((ws) => isWorkspaceAllowed(auth.allowedWorkspaces, ws.name));
    entries = [...workspaces]
      .sort((a, b) => compareLex(a.name, b.name))
      .map((ws): McpResource => {
        const lastModified = formatCommitTimestamp(ws.lastCommit?.timestamp);
        return {
          uri: encodeFileUri(`workspaces/${ws.name}`),
          name: ws.name,
          mimeType: "inode/directory",
          ...(lastModified ? { annotations: { lastModified } } : {}),
        };
      });
  } else if (target.kind === "skills") {
    const skillsRepo = await fetchSkillsRepoList(auth, url.origin);
    const skillMetaByEntry = new Map<string, McpSkillFrontmatter>();
    for (const skill of skillsRepo.skills) {
      const valid = extractValidSkillFrontmatter(skill);
      if (valid) {
        skillMetaByEntry.set(skill.entryPath, valid);
      }
    }
    const lastModified = formatCommitTimestamp(skillsRepo.commits[0]?.timestamp);
    const visibleFiles =
      auth.allowedSkills !== undefined
        ? skillsRepo.files.filter((f) => isSkillPathAllowed(auth.allowedSkills, f.path))
        : skillsRepo.files;
    entries = listDirectDirectoryChildren({
      uriPrefix: "skills",
      subpath: target.subpath,
      canonicalDirUri: target.canonicalUri,
      files: visibleFiles,
      lastModified,
      skillMetaByEntry,
    });
  } else {
    if (!isWorkspaceAllowed(auth.allowedWorkspaces, target.workspace)) {
      throw new McpJsonRpcError(
        MCP_INVALID_PARAMS_CODE,
        `Directory not found: ${target.canonicalUri}`,
        { uri: target.canonicalUri, reason: "notFound" },
      );
    }
    const res = await auth.stub.repoFiles(
      auth.userId,
      { scope: "workspace", workspace: target.workspace, op: "tree" },
      url.origin,
    );
    if (!res.ok) {
      if (res.status === 404) {
        throw new McpJsonRpcError(
          MCP_INVALID_PARAMS_CODE,
          `Directory not found: ${target.canonicalUri}`,
          { uri: target.canonicalUri, reason: "notFound" },
        );
      }
      throw mapRepoFailure(res.status, res.error);
    }
    const tree = assertWorkspaceTreeResult(res.value);
    const lastModified = formatCommitTimestamp(tree.commits[0]?.timestamp);
    entries = listDirectDirectoryChildren({
      uriPrefix: `workspaces/${target.workspace}`,
      subpath: target.subpath,
      canonicalDirUri: target.canonicalUri,
      files: tree.files,
      lastModified,
    });
  }

  const { page, nextCursor } = paginateItems(entries, params.cursor, pageSize);
  return {
    resultType: "complete",
    resources: page,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ttlMs: MCP_RESOURCES_TTL_MS,
    cacheScope: "private",
  };
}

export async function handleSkillsList(
  params: Record<string, unknown>,
  url: URL,
  auth: McpResourcesAuthContext,
  pageSize = MCP_RESOURCES_PAGE_SIZE,
): Promise<McpSkillsListResult> {
  decodePageCursor(params.cursor);
  const skillsRepo = await fetchSkillsRepoList(auth, url.origin);
  const visibleSkills = filterVisibleSkills(skillsRepo.skills, auth.allowedSkills);
  const entries = buildSpecSkillEntries(visibleSkills);
  const { page, nextCursor } = paginateItems(entries, params.cursor, pageSize);
  return {
    resultType: "complete",
    skills: page,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ttlMs: MCP_SKILLS_TTL_MS,
    cacheScope: "private",
  };
}

export async function handleSkillsGet(
  params: Record<string, unknown>,
  url: URL,
  auth: McpResourcesAuthContext,
): Promise<McpSkillGetResult> {
  const target = parseFileResourceUri(params.uri);
  if (target.scope !== "skills" || !target.path.endsWith("/SKILL.md")) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      `No skill is served at ${target.canonicalUri}`,
    );
  }
  if (!isSkillPathAllowed(auth.allowedSkills, target.path)) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      `No skill is served at ${target.canonicalUri}`,
    );
  }
  const skillsRepo = await fetchSkillsRepoList(auth, url.origin);
  const visibleSkills = filterVisibleSkills(skillsRepo.skills, auth.allowedSkills);
  const entries = buildSpecSkillEntries(visibleSkills);
  const match = entries.find((entry) => entry.uri === target.canonicalUri);
  if (!match) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      `No skill is served at ${target.canonicalUri}`,
    );
  }
  return {
    resultType: "complete",
    skill: match,
    ttlMs: MCP_SKILLS_TTL_MS,
    cacheScope: "private",
  };
}

function filterVisibleSkills(
  skills: readonly SkillSummary[],
  allowedSkills: readonly string[] | undefined,
): SkillSummary[] {
  if (allowedSkills === undefined) return [...skills];
  // Frontmatter names are author-controlled labels, not authorization identities.
  return skills
    .filter(
      (skill) =>
        isSkillPathAllowed(allowedSkills, skill.entryPath) &&
        isSkillPathAllowed(allowedSkills, `${skill.dir}/SKILL.md`),
    )
    .map((skill) => ({
      ...skill,
      files: skill.files.filter((file) => isSkillPathAllowed(allowedSkills, file.path)),
    }));
}

function buildSpecSkillEntries(skills: readonly SkillSummary[]): McpSkillEntry[] {
  const entries: McpSkillEntry[] = [];
  for (const skill of skills) {
    const frontmatter = extractValidSkillFrontmatter(skill);
    if (!frontmatter) continue;
    const skillUri = encodeFileUri("skills", skill.entryPath);
    const manifestFiles = sortFiles(skill.files).filter((f) => !isHiddenPlaceholder(f.path));
    const hasAllDigests =
      manifestFiles.length > 0 &&
      manifestFiles.every((f) => typeof f.sha256 === "string" && SHA256_HEX_RE.test(f.sha256));

    const resources: readonly McpSkillResource[] | "dynamic" = hasAllDigests
      ? manifestFiles.map((f) => ({
          uri: encodeFileUri("skills", f.path),
          digest: `sha256:${f.sha256}`,
          size: f.size,
        }))
      : "dynamic";

    entries.push({
      uri: skillUri,
      frontmatter,
      resources,
    });
  }
  return entries.sort((a, b) => compareLex(a.uri, b.uri));
}

function extractValidSkillFrontmatter(skill: SkillSummary): McpSkillFrontmatter | null {
  // SEP-2640 & Agent Skills spec require SKILL.md inside a named directory
  // whose final path segment equals frontmatter.name, and YAML frontmatter with
  // string `name` and `description`.
  if (!skill.dir || !skill.entryPath.endsWith("/SKILL.md")) {
    return null;
  }
  const fm = skill.frontmatter;
  if (!fm || !isRecord(fm)) {
    return null;
  }
  const fmName = fm.name;
  const fmDescription = fm.description;
  if (typeof fmName !== "string" || !fmName.trim()) {
    return null;
  }
  if (typeof fmDescription !== "string" || !fmDescription.trim()) {
    return null;
  }
  const dirSegments = skill.dir.split("/").filter(Boolean);
  const finalSegment = dirSegments[dirSegments.length - 1];
  if (!finalSegment || finalSegment !== fmName) {
    return null;
  }
  return {
    ...fm,
    name: fmName,
    description: fmDescription,
  };
}

function listDirectDirectoryChildren(params: {
  readonly uriPrefix: string;
  readonly subpath: string;
  readonly canonicalDirUri: string;
  readonly files: readonly RepoFileEntry[];
  readonly lastModified?: string;
  readonly skillMetaByEntry?: ReadonlyMap<string, McpSkillFrontmatter>;
}): McpResource[] {
  const visibleFiles = params.files.filter((f) => !isHiddenPlaceholder(f.path));

  if (params.subpath) {
    const exactFile = visibleFiles.find((f) => f.path === params.subpath);
    if (exactFile) {
      throw new McpJsonRpcError(
        MCP_INVALID_PARAMS_CODE,
        `${params.canonicalDirUri} is not a directory resource`,
        { uri: params.canonicalDirUri, reason: "invalidUri" },
      );
    }
  }

  const prefix = params.subpath ? `${params.subpath}/` : "";
  const childDirs = new Set<string>();
  const childFiles: RepoFileEntry[] = [];

  for (const file of visibleFiles) {
    if (prefix && !file.path.startsWith(prefix)) continue;
    const remainder = prefix ? file.path.slice(prefix.length) : file.path;
    const slashIdx = remainder.indexOf("/");
    if (slashIdx === -1) {
      childFiles.push(file);
    } else {
      const dirSeg = remainder.slice(0, slashIdx);
      if (dirSeg) childDirs.add(dirSeg);
    }
  }

  if (params.subpath && childDirs.size === 0 && childFiles.length === 0) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      `Directory not found: ${params.canonicalDirUri}`,
      { uri: params.canonicalDirUri, reason: "notFound" },
    );
  }

  const resources: McpResource[] = [];
  for (const dirName of [...childDirs].sort(compareLex)) {
    const relDir = params.subpath ? `${params.subpath}/${dirName}` : dirName;
    resources.push({
      uri: encodeFileUri(params.uriPrefix, relDir),
      name: dirName,
      mimeType: "inode/directory",
      ...(params.lastModified ? { annotations: { lastModified: params.lastModified } } : {}),
    });
  }

  for (const file of sortFiles(childFiles)) {
    const skillMeta = params.skillMetaByEntry?.get(file.path);
    const revisionMeta =
      typeof file.sha256 === "string" && SHA256_HEX_RE.test(file.sha256)
        ? { [RESOURCE_REVISION_META_KEY]: `sha256:${file.sha256}` }
        : undefined;
    resources.push(
      buildFileResource({
        uri: encodeFileUri(params.uriPrefix, file.path),
        file,
        description: skillMeta?.description,
        lastModified: params.lastModified,
        meta: revisionMeta,
      }),
    );
  }

  return resources.sort((a, b) => compareLex(a.name, b.name) || compareLex(a.uri, b.uri));
}

function buildFileResource(params: {
  readonly uri: string;
  readonly file: RepoFileEntry;
  readonly nameOverride?: string;
  readonly description?: string;
  readonly lastModified?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}): McpResource {
  return {
    uri: params.uri,
    name: params.nameOverride ?? basename(params.file.path),
    ...(params.description ? { description: params.description } : {}),
    mimeType: inferMimeType(params.file.path, params.file.isBinary),
    size: params.file.size,
    ...(params.lastModified ? { annotations: { lastModified: params.lastModified } } : {}),
    ...(params.meta ? { _meta: params.meta } : {}),
  };
}

async function fetchSkillsRepoList(
  auth: McpResourcesAuthContext,
  selfOrigin: string,
): Promise<SkillsListResult> {
  const res = await auth.stub.repoFiles(auth.userId, { scope: "skills", op: "list" }, selfOrigin);
  if (!res.ok) {
    throw mapRepoFailure(res.status, res.error);
  }
  return assertSkillsListResult(res.value);
}

async function fetchWorkspaceList(
  auth: McpResourcesAuthContext,
  options?: ListWorkspacesOptions,
): Promise<WorkspaceRepoInfo[]> {
  const res = await auth.stub.listWorkspaces(auth.userId, options);
  if (!res.ok) {
    throw mapRepoFailure(res.status, res.error);
  }
  return res.value;
}

function mapRepoFailure(status: number, message: string): McpJsonRpcError {
  if (status === 400) {
    return new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, message);
  }
  return new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, message);
}

function assertSkillsListResult(value: RepoFileActionResult): SkillsListResult {
  if ("skills" in value && "files" in value && "commits" in value) {
    return value;
  }
  throw new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, "Unexpected skills repository response");
}

function assertWorkspaceTreeResult(value: RepoFileActionResult): WorkspaceTreeResult {
  if ("workspace" in value && "files" in value && "commits" in value) {
    return value;
  }
  throw new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, "Unexpected workspace tree response");
}

function assertRepoFileReadResult(value: RepoFileActionResult): RepoFileReadResult {
  if ("content" in value && "isBinary" in value && "size" in value) {
    return value;
  }
  throw new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, "Unexpected file read response");
}

function formatCommitTimestamp(timestampMs: number | undefined): string | undefined {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return undefined;
  }
  return new Date(timestampMs).toISOString();
}

function isHiddenPlaceholder(relPath: string): boolean {
  return basename(relPath) === ".gitkeep";
}

function basename(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? relPath : relPath.slice(idx + 1);
}

function sortFiles(files: readonly RepoFileEntry[]): RepoFileEntry[] {
  return [...files].sort((a, b) => compareLex(a.path, b.path));
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function next(): Promise<void> {
    const idx = cursor++;
    if (idx >= items.length) return;
    const item = items[idx];
    if (item !== undefined) {
      results[idx] = await worker(item);
    }
    return next();
  }

  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, () => next()));
  return results;
}
