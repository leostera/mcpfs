/**
 * Experimental MCP Filesystems Extension (`io.modelcontextprotocol/resource-operations`):
 * `resources/stat`, `resources/write`, and `resources/delete` with opaque ETag-style
 * revisions (`ifMatch` / `ifNoneMatch: "*"`) and atomic Git-backed conflict control.
 *
 * Follows modelcontextprotocol/experimental-ext-filesystems (`docs/proposals/resource-operations.md`).
 */

import {
  isSessionScoped,
  isSkillPathAllowed,
  isWorkspaceAllowed,
} from "../../auth.js";
import {
  isRecord,
  normalizeRepoRelativePath,
  parseWorkspaceName,
  type RepoFileAction,
  type RepoFileActionResult,
  type RepoFileDeleteResult,
  type RepoFileEntry,
  type RepoFileWriteInput,
  type RepoFileWriteResult,
  type RepoWritePrecondition,
  type SkillsListResult,
  type WorkspaceTreeResult,
} from "../../types.js";
import {
  encodeFileUri,
  inferMimeType,
  MCP_INTERNAL_ERROR_CODE,
  MCP_INVALID_PARAMS_CODE,
  MCP_OPERATION_NOT_SUPPORTED_CODE,
  MCP_PRECONDITION_FAILED_CODE,
  McpJsonRpcError,
  type McpResource,
  type McpResourcesAuthContext,
} from "./resources.js";

const MAX_URI_LENGTH = 1024;
const RFC3986_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

export interface McpResourceChange {
  readonly uri: string;
  readonly effect: "created" | "updated" | "deleted";
  readonly previousRevision?: string;
  readonly revision?: string;
}

export interface McpResourceStatResult {
  readonly resultType: "complete";
  readonly resource: McpResource;
  readonly revision: string;
  readonly ttlMs: number;
  readonly cacheScope: "private";
}

export interface McpResourceWriteResult {
  readonly resultType: "complete";
  readonly resource: McpResource;
  readonly revision: string;
  readonly changes: readonly McpResourceChange[];
}

export interface McpResourceDeleteResult {
  readonly resultType: "complete";
  readonly changes: readonly McpResourceChange[];
}

type ParsedOpsTarget =
  | { readonly kind: "skills_root"; readonly canonicalUri: "file:///skills" }
  | { readonly kind: "skills_path"; readonly path: string; readonly canonicalUri: string }
  | { readonly kind: "workspaces_root"; readonly canonicalUri: "file:///workspaces" }
  | { readonly kind: "workspace_root"; readonly workspace: string; readonly canonicalUri: string }
  | {
      readonly kind: "workspace_path";
      readonly workspace: string;
      readonly path: string;
      readonly canonicalUri: string;
    };

export async function handleResourcesStat(
  params: Record<string, unknown>,
  url: URL,
  auth: McpResourcesAuthContext,
): Promise<McpResourceStatResult> {
  const target = parseResourceOpsUri(params.uri);

  if (target.kind === "workspaces_root") {
    const wsRes = await auth.stub.listWorkspaces(auth.userId, {
      includeTokens: false,
      includeSummaries: true,
    });
    if (!wsRes.ok) {
      throw new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, wsRes.error);
    }
    const visibleWorkspaces =
      auth.allowedWorkspaces !== undefined
        ? wsRes.value.filter((ws) => isWorkspaceAllowed(auth.allowedWorkspaces, ws.name))
        : wsRes.value;
    const sorted = [...visibleWorkspaces].sort((a, b) => compareLex(a.name, b.name));
    const latestMs = sorted.reduce<number | undefined>((acc, ws) => {
      const ts = ws.lastCommit?.timestamp;
      if (typeof ts !== "number") return acc;
      return acc === undefined || ts > acc ? ts : acc;
    }, undefined);
    const dirRev = await computeDirectoryRevision(sorted.map((ws) => `d:${ws.name}`));
    const lastModified = formatTimestamp(latestMs);
    return {
      resultType: "complete",
      resource: {
        uri: target.canonicalUri,
        name: "workspaces",
        mimeType: "inode/directory",
        ...(lastModified ? { annotations: { lastModified } } : {}),
      },
      revision: dirRev,
      ttlMs: 0,
      cacheScope: "private",
    };
  }

  if (target.kind === "skills_root" || target.kind === "skills_path") {
    if (target.kind === "skills_path" && !isSkillPathAllowed(auth.allowedSkills, target.path)) {
      throw notFoundError(target.canonicalUri);
    }
    const res = await auth.stub.repoFiles(auth.userId, { scope: "skills", op: "list" }, url.origin);
    if (!res.ok) {
      throw new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, res.error);
    }
    const list = assertSkillsList(res.value);
    const visibleFiles =
      auth.allowedSkills !== undefined
        ? list.files.filter((f) => isSkillPathAllowed(auth.allowedSkills, f.path))
        : list.files;
    const lastModified = formatTimestamp(list.commits[0]?.timestamp);
    return statFromRepoFiles({
      canonicalUri: target.canonicalUri,
      rootName: "skills",
      subpath: target.kind === "skills_path" ? target.path : "",
      files: visibleFiles,
      lastModified,
    });
  }

  const wsName = target.workspace;
  if (!isWorkspaceAllowed(auth.allowedWorkspaces, wsName)) {
    throw notFoundError(target.canonicalUri);
  }
  const res = await auth.stub.repoFiles(
    auth.userId,
    { scope: "workspace", workspace: wsName, op: "tree" },
    url.origin,
  );
  if (!res.ok) {
    if (res.status === 404) {
      throw notFoundError(target.canonicalUri);
    }
    throw new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, res.error);
  }
  const tree = assertWorkspaceTree(res.value);
  const lastModified = formatTimestamp(tree.commits[0]?.timestamp);
  return statFromRepoFiles({
    canonicalUri: target.canonicalUri,
    rootName: wsName,
    subpath: target.kind === "workspace_path" ? target.path : "",
    files: tree.files,
    lastModified,
  });
}

export async function handleResourcesWrite(
  params: Record<string, unknown>,
  url: URL,
  auth: McpResourcesAuthContext,
): Promise<McpResourceWriteResult> {
  const target = parseResourceOpsUri(params.uri);
  const precondition = parseWritePrecondition(params);
  const contents = parseWriteContents(params.contents);

  if (isSessionScoped(auth)) {
    throw notSupportedError(
      target.canonicalUri,
      "Scoped device session is not permitted to mutate resources",
    );
  }

  if (target.kind !== "skills_path" && target.kind !== "workspace_path") {
    throw notSupportedError(target.canonicalUri, "Cannot write directly to a directory resource");
  }

  const writeInput: RepoFileWriteInput = {
    path: target.path,
    content: contents.text ?? "",
    ...(contents.blobBase64 !== undefined ? { blobBase64: contents.blobBase64 } : {}),
    message:
      precondition.mode === "if_none_match"
        ? `Create ${target.path} via MCP`
        : `Update ${target.path} via MCP`,
    precondition,
  };

  const action: RepoFileAction =
    target.kind === "skills_path"
      ? { scope: "skills", op: "write", input: writeInput }
      : { scope: "workspace", workspace: target.workspace, op: "write", input: writeInput };

  const res = await auth.stub.repoFiles(auth.userId, action, url.origin);
  if (!res.ok) {
    throw mapMutationFailure({
      uri: target.canonicalUri,
      status: res.status,
      error: res.error,
      errorCode: res.errorCode,
      extra: res.extra,
      isCreate: precondition.mode === "if_none_match",
    });
  }

  const written = assertRepoFileWrite(res.value);
  const revision = await resolveWrittenRevision(written, contents);
  const isBinary = contents.blobBase64 !== undefined;
  const mimeType = contents.mimeType ?? inferMimeType(written.path, isBinary);
  const lastModified = written.lastModified ?? new Date().toISOString();

  const effect: "created" | "updated" =
    precondition.mode === "if_none_match" ? "created" : "updated";
  const previousRevision =
    effect === "updated"
      ? written.previousSha256 && SHA256_HEX_RE.test(written.previousSha256)
        ? `sha256:${written.previousSha256}`
        : precondition.mode === "if_match"
          ? precondition.expectedRevision
          : undefined
      : undefined;

  const change: McpResourceChange = {
    uri: target.canonicalUri,
    effect,
    ...(previousRevision !== undefined ? { previousRevision } : {}),
    revision,
  };

  return {
    resultType: "complete",
    resource: {
      uri: target.canonicalUri,
      name: basename(written.path),
      mimeType,
      size: written.size,
      annotations: { lastModified },
    },
    revision,
    changes: [change],
  };
}

export async function handleResourcesDelete(
  params: Record<string, unknown>,
  url: URL,
  auth: McpResourcesAuthContext,
): Promise<McpResourceDeleteResult> {
  const target = parseResourceOpsUri(params.uri);
  const ifMatch = parseDeleteIfMatch(params);

  if (isSessionScoped(auth)) {
    throw notSupportedError(
      target.canonicalUri,
      "Scoped device session is not permitted to delete resources",
    );
  }

  if (target.kind !== "skills_path" && target.kind !== "workspace_path") {
    throw notSupportedError(target.canonicalUri, "Deleting a directory resource is not supported");
  }

  const precondition = { mode: "if_match" as const, expectedRevision: ifMatch };
  const action: RepoFileAction =
    target.kind === "skills_path"
      ? {
          scope: "skills",
          op: "delete",
          path: target.path,
          message: `Delete ${target.path} via MCP`,
          precondition,
        }
      : {
          scope: "workspace",
          workspace: target.workspace,
          op: "delete",
          path: target.path,
          message: `Delete ${target.path} via MCP`,
          precondition,
        };

  const res = await auth.stub.repoFiles(auth.userId, action, url.origin);
  if (!res.ok) {
    throw mapMutationFailure({
      uri: target.canonicalUri,
      status: res.status,
      error: res.error,
      errorCode: res.errorCode,
      extra: res.extra,
      isCreate: false,
    });
  }

  const deleted = assertRepoFileDelete(res.value);
  const previousRevision =
    deleted.previousSha256 && SHA256_HEX_RE.test(deleted.previousSha256)
      ? `sha256:${deleted.previousSha256}`
      : ifMatch;

  return {
    resultType: "complete",
    changes: [
      {
        uri: target.canonicalUri,
        effect: "deleted",
        previousRevision,
      },
    ],
  };
}

async function statFromRepoFiles(params: {
  readonly canonicalUri: string;
  readonly rootName: string;
  readonly subpath: string;
  readonly files: readonly RepoFileEntry[];
  readonly lastModified?: string;
}): Promise<McpResourceStatResult> {
  const visible = params.files.filter((f) => basename(f.path) !== ".gitkeep");

  if (params.subpath) {
    const exactFile = visible.find((f) => f.path === params.subpath);
    if (exactFile) {
      const revision =
        typeof exactFile.sha256 === "string" && SHA256_HEX_RE.test(exactFile.sha256)
          ? `sha256:${exactFile.sha256}`
          : await computeDirectoryRevision([`f:${exactFile.path}:${exactFile.size}`]);
      return {
        resultType: "complete",
        resource: {
          uri: params.canonicalUri,
          name: basename(exactFile.path),
          mimeType: inferMimeType(exactFile.path, exactFile.isBinary),
          size: exactFile.size,
          ...(params.lastModified ? { annotations: { lastModified: params.lastModified } } : {}),
        },
        revision,
        ttlMs: 0,
        cacheScope: "private",
      };
    }
  }

  const prefix = params.subpath ? `${params.subpath}/` : "";
  const directDirs = new Set<string>();
  const directFiles: RepoFileEntry[] = [];

  for (const file of visible) {
    if (prefix && !file.path.startsWith(prefix)) continue;
    const remainder = prefix ? file.path.slice(prefix.length) : file.path;
    const slashIdx = remainder.indexOf("/");
    if (slashIdx === -1) {
      directFiles.push(file);
    } else {
      const seg = remainder.slice(0, slashIdx);
      if (seg) directDirs.add(seg);
    }
  }

  if (params.subpath && directDirs.size === 0 && directFiles.length === 0) {
    throw notFoundError(params.canonicalUri);
  }

  const fingerprintParts: string[] = [
    ...[...directDirs].sort(compareLex).map((d) => `d:${d}`),
    ...[...directFiles]
      .sort((a, b) => compareLex(a.path, b.path))
      .map((f) => `f:${basename(f.path)}:${f.sha256 ?? f.size}`),
  ];
  const dirRev = await computeDirectoryRevision(fingerprintParts);

  return {
    resultType: "complete",
    resource: {
      uri: params.canonicalUri,
      name: params.subpath ? basename(params.subpath) : params.rootName,
      mimeType: "inode/directory",
      ...(params.lastModified ? { annotations: { lastModified: params.lastModified } } : {}),
    },
    revision: dirRev,
    ttlMs: 0,
    cacheScope: "private",
  };
}

function parseResourceOpsUri(rawUri: unknown): ParsedOpsTarget {
  if (typeof rawUri !== "string") {
    throw invalidUriError("", "URI must be a non-empty string");
  }
  const uri = rawUri.trim();
  if (!uri || uri.length > MAX_URI_LENGTH) {
    throw invalidUriError(uri, `URI must be 1..${MAX_URI_LENGTH} characters`);
  }
  if (!RFC3986_SCHEME_RE.test(uri)) {
    throw invalidUriError(uri, "not an absolute URI");
  }
  if (/[\0-\x1f\x7f]/.test(uri) || uri.includes("\\")) {
    throw invalidUriError(uri, "contains forbidden characters");
  }
  if (uri.includes("#") || uri.includes("?") || uri.endsWith("/")) {
    throw invalidUriError(uri, "fragments, query strings, and trailing slashes are not allowed");
  }

  // Reject encoded path separators / control chars or dot segments regardless of scheme.
  if (/%(?:0[0-9a-f]|1[0-9a-f]|2f|5c|7f)/i.test(uri)) {
    throw invalidUriError(uri, "forbidden percent-encoded characters");
  }
  const colonIdx = uri.indexOf(":");
  const hierPart = uri.slice(colonIdx + 1);
  const pathPart = hierPart.startsWith("//")
    ? hierPart.slice(hierPart.indexOf("/", 2) === -1 ? hierPart.length : hierPart.indexOf("/", 2))
    : hierPart;
  for (const rawSeg of pathPart.split("/")) {
    let seg: string;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      throw invalidUriError(uri, "malformed percent-encoding");
    }
    if (seg === "." || seg === ".." || seg.toLowerCase() === ".git") {
      throw invalidUriError(uri, "dot segments and .git segments are not allowed");
    }
  }

  // Foreign schemes or non-empty file:// authority are valid RFC 3986 URIs, just unsupported here.
  if (!uri.startsWith("file:///")) {
    throw notSupportedError(uri, "Operation not supported for this URI scheme");
  }

  const tail = uri.slice("file:///".length);
  const rawSegments = tail.split("/");
  const segments: string[] = [];
  for (const rawSeg of rawSegments) {
    if (!rawSeg) {
      throw invalidUriError(uri, "empty path segments are not allowed");
    }
    const seg = decodeURIComponent(rawSeg);
    if (!seg || seg.includes("/") || seg.includes("\\") || /[\0-\x1f\x7f]/.test(seg)) {
      throw invalidUriError(uri, "forbidden path segment");
    }
    segments.push(seg);
  }

  const root = segments[0];
  if (root === "skills") {
    if (segments.length === 1) {
      return { kind: "skills_root", canonicalUri: "file:///skills" };
    }
    const relPath = validateNormalizedPath(uri, segments.slice(1).join("/"));
    return {
      kind: "skills_path",
      path: relPath,
      canonicalUri: encodeFileUri("skills", relPath),
    };
  }

  if (root === "workspaces") {
    if (segments.length === 1) {
      return { kind: "workspaces_root", canonicalUri: "file:///workspaces" };
    }
    const workspace = validateWorkspaceOrInvalid(uri, segments[1] ?? "");
    if (segments.length === 2) {
      return {
        kind: "workspace_root",
        workspace,
        canonicalUri: encodeFileUri(`workspaces/${workspace}`),
      };
    }
    const relPath = validateNormalizedPath(uri, segments.slice(2).join("/"));
    return {
      kind: "workspace_path",
      workspace,
      path: relPath,
      canonicalUri: encodeFileUri(`workspaces/${workspace}`, relPath),
    };
  }

  throw notSupportedError(uri, "Operation not supported for this URI root");
}

function validateNormalizedPath(uri: string, rawPath: string): string {
  try {
    return normalizeRepoRelativePath(rawPath);
  } catch (err) {
    throw invalidUriError(uri, err instanceof Error ? err.message : "invalid path");
  }
}

function validateWorkspaceOrInvalid(uri: string, rawWorkspace: string): string {
  try {
    return parseWorkspaceName(rawWorkspace);
  } catch (err) {
    throw invalidUriError(uri, err instanceof Error ? err.message : "invalid workspace name");
  }
}

function parseWritePrecondition(params: Record<string, unknown>): RepoWritePrecondition {
  const hasIfMatch = params.ifMatch !== undefined && params.ifMatch !== null;
  const hasIfNoneMatch = params.ifNoneMatch !== undefined && params.ifNoneMatch !== null;

  if (hasIfMatch === hasIfNoneMatch) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      'resources/write requires exactly one of "ifMatch" or "ifNoneMatch": "*"',
    );
  }
  if (hasIfNoneMatch) {
    if (params.ifNoneMatch !== "*") {
      throw new McpJsonRpcError(
        MCP_INVALID_PARAMS_CODE,
        'resources/write "ifNoneMatch" must be "*"',
      );
    }
    return { mode: "if_none_match" };
  }
  if (typeof params.ifMatch !== "string" || !params.ifMatch.trim()) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      'resources/write "ifMatch" must be a non-empty string',
    );
  }
  return { mode: "if_match", expectedRevision: params.ifMatch };
}

function parseDeleteIfMatch(params: Record<string, unknown>): string {
  if (typeof params.ifMatch !== "string" || !params.ifMatch.trim()) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      'resources/delete requires a non-empty string "ifMatch"',
    );
  }
  return params.ifMatch;
}

function parseWriteContents(raw: unknown): {
  readonly text?: string;
  readonly blobBase64?: string;
  readonly mimeType?: string;
} {
  if (!isRecord(raw)) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      'resources/write requires a "contents" object with either "text" or "blob"',
    );
  }
  const hasText = raw.text !== undefined;
  const hasBlob = raw.blob !== undefined;
  if (hasText === hasBlob) {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      'resources/write "contents" must include exactly one of "text" or "blob"',
    );
  }
  let mimeType: string | undefined;
  if (raw.mimeType !== undefined) {
    if (typeof raw.mimeType !== "string" || !raw.mimeType.trim()) {
      throw new McpJsonRpcError(
        MCP_INVALID_PARAMS_CODE,
        'resources/write "contents.mimeType" must be a non-empty string',
      );
    }
    mimeType = raw.mimeType.trim();
  }
  if (hasText) {
    if (typeof raw.text !== "string") {
      throw new McpJsonRpcError(
        MCP_INVALID_PARAMS_CODE,
        'resources/write "contents.text" must be a string',
      );
    }
    return { text: raw.text, ...(mimeType ? { mimeType } : {}) };
  }
  if (typeof raw.blob !== "string") {
    throw new McpJsonRpcError(
      MCP_INVALID_PARAMS_CODE,
      'resources/write "contents.blob" must be a base64 string',
    );
  }
  return { blobBase64: raw.blob, ...(mimeType ? { mimeType } : {}) };
}

function mapMutationFailure(params: {
  readonly uri: string;
  readonly status: number;
  readonly error: string;
  readonly errorCode?: string;
  readonly extra?: Record<string, unknown>;
  readonly isCreate: boolean;
}): McpJsonRpcError {
  const currentRevision =
    params.extra && typeof params.extra.currentRevision === "string"
      ? params.extra.currentRevision
      : undefined;

  if (params.errorCode === "already_exists" && currentRevision !== undefined) {
    return new McpJsonRpcError(
      MCP_PRECONDITION_FAILED_CODE,
      `Resource already exists: ${params.uri}`,
      { uri: params.uri, reason: "alreadyExists", currentRevision },
    );
  }
  if (params.errorCode === "revision_mismatch" && currentRevision !== undefined) {
    return new McpJsonRpcError(
      MCP_PRECONDITION_FAILED_CODE,
      `ifMatch does not match the current revision of ${params.uri}`,
      { uri: params.uri, reason: "revisionMismatch", currentRevision },
    );
  }
  if (params.errorCode === "operation_not_supported") {
    return notSupportedError(params.uri, params.error);
  }
  if (params.errorCode === "file_not_found") {
    return notFoundError(params.uri);
  }
  if (params.errorCode === "workspace_not_found") {
    return params.isCreate
      ? notSupportedError(params.uri, params.error)
      : notFoundError(params.uri);
  }
  if (params.status === 404) {
    return notFoundError(params.uri);
  }
  if (params.status === 400) {
    return new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, params.error, {
      uri: params.uri,
      ...(params.errorCode ? { reason: params.errorCode } : {}),
    });
  }
  return new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, params.error);
}

async function resolveWrittenRevision(
  written: RepoFileWriteResult,
  contents: { readonly text?: string; readonly blobBase64?: string },
): Promise<string> {
  if (typeof written.sha256 === "string" && SHA256_HEX_RE.test(written.sha256)) {
    return `sha256:${written.sha256}`;
  }
  const fallbackBytes =
    contents.text !== undefined
      ? encoder.encode(contents.text)
      : encoder.encode(contents.blobBase64 ?? "");
  return `sha256:${await sha256HexBytes(fallbackBytes)}`;
}

async function computeDirectoryRevision(parts: readonly string[]): Promise<string> {
  const bytes = encoder.encode(parts.join("\n"));
  return `dir:${await sha256HexBytes(bytes)}`;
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

function notFoundError(uri: string): McpJsonRpcError {
  return new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, `Resource not found: ${uri}`, {
    uri,
    reason: "notFound",
  });
}

function invalidUriError(uri: string, detail: string): McpJsonRpcError {
  return new McpJsonRpcError(MCP_INVALID_PARAMS_CODE, `Invalid resource URI ${uri}: ${detail}`, {
    uri,
    reason: "invalidUri",
  });
}

function notSupportedError(uri: string, detail: string): McpJsonRpcError {
  return new McpJsonRpcError(MCP_OPERATION_NOT_SUPPORTED_CODE, `${detail}: ${uri}`, {
    uri,
    reason: "notSupported",
  });
}

function assertSkillsList(value: RepoFileActionResult): SkillsListResult {
  if ("skills" in value && "files" in value && "commits" in value) {
    return value;
  }
  throw new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, "Unexpected skills repository response");
}

function assertWorkspaceTree(value: RepoFileActionResult): WorkspaceTreeResult {
  if ("workspace" in value && "files" in value && "commits" in value) {
    return value;
  }
  throw new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, "Unexpected workspace tree response");
}

function assertRepoFileWrite(value: RepoFileActionResult): RepoFileWriteResult {
  if ("changed" in value && "size" in value && "commit" in value) {
    return value;
  }
  throw new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, "Unexpected file write response");
}

function assertRepoFileDelete(value: RepoFileActionResult): RepoFileDeleteResult {
  if ("deletedFiles" in value && "commit" in value) {
    return value;
  }
  throw new McpJsonRpcError(MCP_INTERNAL_ERROR_CODE, "Unexpected file delete response");
}

function formatTimestamp(timestampMs: number | undefined): string | undefined {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return undefined;
  }
  return new Date(timestampMs).toISOString();
}

function basename(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? relPath : relPath.slice(idx + 1);
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
