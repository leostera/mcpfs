import { isSessionScoped, isSkillPathAllowed, isWorkspaceAllowed } from "../../auth.js";
import { isValidCommitOid, normalizeCommitHint } from "../../projection/artifacts-cache.js";
import {
  HttpError,
  normalizeRepoRelativePath,
  parseRepoFileWriteInput,
  parseSkillImportInput,
  parseWorkspaceBranchName,
  parseWorkspaceExportInput,
  parseWorkspaceImportInput,
  parseWorkspaceName,
  type RepoDeletePrecondition,
  type RepoFileAction,
} from "../../types.js";
import type { McpSelfAuthContext, McpDoResult } from "./self-types.js";
import { McpRpcError } from "../../mcp-client.js";

const string = { type: "string" };
const path = { type: "string", minLength: 1, maxLength: 512, description: "Repository-relative file path." };
const name = { type: "string", minLength: 1, maxLength: 32, pattern: "^[a-z0-9][a-z0-9._-]*$", description: "Workspace name." };
const branch = { type: "string", description: "Optional workspace Git branch." };
const history = { commit: { type: "string", description: "Optional current commit cache hint (not a historical revision)." } };
const read = { ...history, at: { type: "string", pattern: "^[0-9a-fA-F]{40}$", description: "Read at this historical commit SHA." } };
const write = {
  path,
  content: { type: "string", maxLength: 524288 },
  message: { type: "string", maxLength: 240 },
  ifMatch: { type: "string", minLength: 1, maxLength: 128 },
  ifNoneMatch: { const: "*", type: "string" },
};
const deleteIfMatch = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  description:
    "Optional expected file revision (e.g. sha256:<hex>) for conditional single-file delete. Not supported for directory paths (ending with '/').",
};
const gitImport = {
  url: { type: "string", minLength: 1, maxLength: 2048 },
  name: { type: "string", minLength: 1, maxLength: 64, description: "Optional imported repository or skill name." },
  branch: string,
  subpath: { type: "string", maxLength: 512 },
  token: { type: "string", maxLength: 512, description: "Optional source Git credential. Never include in saved skills." },
};

function tool(name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) {
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } };
}

/** Additive tool facade over the existing account repository operations; no independent storage or Git behavior. */
export const NATIVE_FILE_TOOLS = [
  tool("mcpfs_skills_list", "List visible skills and their files."),
  tool("mcpfs_skills_read", "Read a skill file, optionally at a historical commit.", { path, ...read }, ["path"]),
  tool("mcpfs_skills_history", "List commit history for a skill file.", { path, ...history }, ["path"]),
  tool("mcpfs_skills_write", "Save a skill file with secret scanning and optional revision preconditions. Unscoped sessions only.", write, ["path", "content"]),
  tool(
    "mcpfs_skills_delete",
    "Delete a skill file or directory (trailing '/'). Accepts optional ifMatch for conditional single-file delete (not supported for directories). Unscoped sessions only.",
    { path, message: string, ifMatch: deleteIfMatch },
    ["path"],
  ),
  tool("mcpfs_skills_import", "Import skills from a Git repository using existing account import rules. Unscoped sessions only.", gitImport, ["url"]),
  tool("mcpfs_workspaces_list", "List visible workspaces and summaries without Git credentials."),
  tool("mcpfs_workspaces_create", "Explicitly create or recreate a workspace. Unscoped sessions only.", { name }, ["name"]),
  tool("mcpfs_workspaces_delete", "Delete a workspace. Unscoped sessions only.", { name }, ["name"]),
  tool("mcpfs_workspaces_tree", "List files in a visible workspace.", { name, branch }, ["name"]),
  tool("mcpfs_workspaces_read", "Read a workspace file, optionally at a historical commit.", { name, path, branch, ...read }, ["name", "path"]),
  tool("mcpfs_workspaces_history", "List commit history for a workspace file.", { name, path, branch, ...history }, ["name", "path"]),
  tool("mcpfs_workspaces_write", "Save a workspace file with secret scanning and optional revision preconditions. Unscoped sessions only.", { name, branch, ...write }, ["name", "path", "content"]),
  tool(
    "mcpfs_workspaces_delete_file",
    "Delete a workspace file or directory (trailing '/'). Accepts optional ifMatch for conditional single-file delete (not supported for directories). Unscoped sessions only.",
    { name, path, branch, message: string, ifMatch: deleteIfMatch },
    ["name", "path"],
  ),
  tool("mcpfs_workspaces_import", "Import a Git repository as a workspace. Unscoped sessions only.", gitImport, ["url"]),
  tool("mcpfs_workspaces_export", "Explicitly issue temporary Git access credentials for a workspace (sensitive result). Unscoped sessions only.", {
    name, access: { type: "string", enum: ["read", "write"] }, ttlSeconds: { type: "integer", minimum: 300, maximum: 86400 },
  }, ["name"]),
] as const;

export function isNativeFileTool(name: string): boolean {
  return NATIVE_FILE_TOOLS.some((tool) => tool.name === name);
}

function unwrap<T>(result: McpDoResult<T>): T {
  if (result.ok) return result.value;
  if (result.code !== undefined) throw new McpRpcError(result.code, result.error);
  throw new HttpError(result.status, result.error, result.details, result.errorCode, result.extra);
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, `Field '${key}' must be a non-empty string`);
  return value.trim();
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  if (args[key] === undefined) return undefined;
  if (typeof args[key] !== "string") throw new HttpError(400, `Field '${key}' must be a string`);
  return args[key];
}

function parseDeletePrecondition(args: Record<string, unknown>): RepoDeletePrecondition | undefined {
  const raw = args.ifMatch;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new HttpError(400, "Field 'ifMatch' must be a non-empty string", undefined, "invalid_if_match");
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new HttpError(
      400,
      "Field 'ifMatch' must be a non-empty string up to 128 characters",
      undefined,
      "invalid_if_match",
    );
  }
  return { mode: "if_match", expectedRevision: trimmed };
}

function parseDeletePath(args: Record<string, unknown>, hasPrecondition: boolean): string {
  const rawPath = requiredString(args, "path");
  const path = normalizeRepoRelativePath(rawPath, { allowTrailingSlash: !hasPrecondition });
  // Preserve the explicit directory marker consumed by deleteArtifactsRepoPath (only when unconditional).
  return rawPath.endsWith("/") ? `${path}/` : path;
}

function revisionOptions(args: Record<string, unknown>, historical: boolean) {
  const rawAt = historical ? optionalString(args, "at") : undefined;
  const at = rawAt?.trim().toLowerCase();
  if (rawAt !== undefined && !isValidCommitOid(at)) throw new HttpError(400, "Invalid commit SHA for 'at'", undefined, "invalid_commit");
  const commitHint = at ? undefined : normalizeCommitHint(optionalString(args, "commit"));
  return { ...(at ? { at } : {}), ...(commitHint ? { commitHint } : {}) };
}

function assertMutationAllowed(auth: McpSelfAuthContext): void {
  if (isSessionScoped(auth)) throw new HttpError(403, "Scoped device session is not permitted to perform administrative account mutations", undefined, "scoped_device_forbidden");
}

export async function executeNativeFileTool(
  toolName: string,
  args: Record<string, unknown>,
  url: URL,
  auth: McpSelfAuthContext,
): Promise<unknown> {
  const definition = NATIVE_FILE_TOOLS.find((tool) => tool.name === toolName);
  if (!definition) throw new HttpError(404, `Unknown mcpfs tool "${toolName}"`);
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(definition.inputSchema.properties, key)) throw new HttpError(400, `Unknown field '${key}'`);
  }
  const skills = toolName.startsWith("mcpfs_skills_");
  const op = toolName.slice(skills ? "mcpfs_skills_".length : "mcpfs_workspaces_".length);
  if (!["list", "read", "history", "tree"].includes(op)) assertMutationAllowed(auth);

  if (toolName === "mcpfs_workspaces_list") {
    const workspaces = unwrap(await auth.stub.listWorkspaces(auth.userId, { includeTokens: false, includeSummaries: true }));
    return { workspaces: workspaces.filter((ws) => isWorkspaceAllowed(auth.allowedWorkspaces, ws.name)).map((ws) => ({
      name: ws.name, repo: ws.repo, remote: ws.remote, ...(ws.createdAt ? { createdAt: ws.createdAt } : {}),
      lastCommit: ws.lastCommit ?? null, fileCount: ws.fileCount ?? 0,
    })) };
  }
  if (toolName === "mcpfs_workspaces_create") {
    const ws = unwrap(await auth.stub.ensureWorkspace(auth.userId, parseWorkspaceName(requiredString(args, "name")), { allowRecreateDeleted: true }));
    return { name: ws.name, repo: ws.repo, remote: ws.remote, created: ws.created, ...(ws.createdAt ? { createdAt: ws.createdAt } : {}) };
  }
  if (toolName === "mcpfs_workspaces_delete") {
    return unwrap(await auth.stub.deleteWorkspace(parseWorkspaceName(requiredString(args, "name"))));
  }

  let action: RepoFileAction;
  if (skills) {
    switch (op) {
      case "list": action = { scope: "skills", op: "list" }; break;
      case "import": action = { scope: "skills", op: "import", input: parseSkillImportInput(args) }; break;
      case "write": action = { scope: "skills", op: "write", input: parseRepoFileWriteInput(args) }; break;
      case "delete": {
        const precondition = parseDeletePrecondition(args);
        action = {
          scope: "skills",
          op: "delete",
          path: parseDeletePath(args, precondition !== undefined),
          message: optionalString(args, "message"),
          ...(precondition ? { precondition } : {}),
        };
        break;
      }
      case "read":
      case "history": {
        const path = normalizeRepoRelativePath(requiredString(args, "path"));
        if (!isSkillPathAllowed(auth.allowedSkills, path)) throw new HttpError(403, `Session is not allowed to read skill path "${path}"`, undefined, "scoped_skill_forbidden");
        action = { scope: "skills", op, path, ...revisionOptions(args, op === "read") };
        break;
      }
      default: throw new HttpError(404, `Unknown mcpfs tool "${toolName}"`);
    }
  } else if (op === "import") {
    const input = parseWorkspaceImportInput(args);
    action = { scope: "workspace", workspace: input.name?.trim() || "import", op: "import", input };
  } else {
    const workspace = parseWorkspaceName(requiredString(args, "name"));
    if (!isWorkspaceAllowed(auth.allowedWorkspaces, workspace)) throw new HttpError(403, `Session is not allowed to access workspace "${workspace}"`, undefined, "scoped_workspace_forbidden");
    const rawBranch = optionalString(args, "branch");
    const branch = rawBranch?.trim() ? parseWorkspaceBranchName(rawBranch) : undefined;
    switch (op) {
      case "tree": action = { scope: "workspace", workspace, op, ...(branch ? { branch } : {}) }; break;
      case "read":
      case "history": action = { scope: "workspace", workspace, op, path: normalizeRepoRelativePath(requiredString(args, "path")), ...(branch ? { branch } : {}), ...revisionOptions(args, op === "read") }; break;
      case "write": action = { scope: "workspace", workspace, op, input: parseRepoFileWriteInput(args), ...(branch ? { branch } : {}) }; break;
      case "delete_file": {
        const precondition = parseDeletePrecondition(args);
        action = {
          scope: "workspace",
          workspace,
          op: "delete",
          path: parseDeletePath(args, precondition !== undefined),
          message: optionalString(args, "message"),
          ...(precondition ? { precondition } : {}),
          ...(branch ? { branch } : {}),
        };
        break;
      }
      case "export": action = { scope: "workspace", workspace, op, input: parseWorkspaceExportInput(args) }; break;
      default: throw new HttpError(404, `Unknown mcpfs tool "${toolName}"`);
    }
  }
  const result = unwrap(await auth.stub.repoFiles(auth.userId, action, url.origin));
  if (toolName === "mcpfs_skills_list" && "skills" in result && "files" in result) {
    // Frontmatter names are author-controlled labels, not authorization identities.
    const visiblePath = (path: string) => isSkillPathAllowed(auth.allowedSkills, path);
    return {
      ...result,
      skills: result.skills
        .filter((skill) => visiblePath(skill.entryPath) && visiblePath(`${skill.dir}/SKILL.md`))
        .map((skill) => ({ ...skill, files: skill.files.filter((file) => visiblePath(file.path)) })),
      files: result.files.filter((file) => visiblePath(file.path)),
      // Commit messages are repository-wide author text, not path-scoped metadata.
      ...(auth.allowedSkills !== undefined ? { commits: [] } : {}),
    };
  }
  return result;
}
