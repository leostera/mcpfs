import type {
  AuditCallEntry,
  AuditQueryOptions,
  ListWorkspacesOptions,
  McpToolCallResult,
  PublicServerInfo,
  RepoFileAction,
  RepoFileActionResult,
  RpcCallInput,
  SessionRequestMeta,
  ServerUpsertInput,
  ServerUpsertResult,
  SyncRecord,
  ToolCatalogQuery,
  ToolCatalogResult,
  WorkspaceRepoInfo,
} from "../../types.js";

export type McpDoResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly details?: unknown;
      readonly code?: number;
      readonly errorCode?: string;
      readonly extra?: Record<string, unknown>;
    };

export interface McpSelfAccountStub {
  listServers(): Promise<{ servers: PublicServerInfo[]; lastSync: SyncRecord | null }>;
  upsertServer(
    userId: string,
    input: ServerUpsertInput,
    selfOrigin: string,
  ): Promise<McpDoResult<ServerUpsertResult>>;
  deleteServer(
    userId: string,
    rawName: string,
    selfOrigin: string,
  ): Promise<McpDoResult<{ deleted: true; sync: SyncRecord }>>;
  syncNow(userId: string, selfOrigin: string): Promise<McpDoResult<SyncRecord>>;
  listWorkspaces(
    userId: string,
    options?: ListWorkspacesOptions,
  ): Promise<McpDoResult<WorkspaceRepoInfo[]>>;
  ensureWorkspace(
    userId: string,
    rawName: string,
    options?: { readonly allowRecreateDeleted?: boolean },
  ): Promise<McpDoResult<WorkspaceRepoInfo & { created: boolean }>>;
  deleteWorkspace(rawName: string): Promise<McpDoResult<{ deleted: true }>>;
  repoFiles(
    userId: string,
    action: RepoFileAction,
    selfOrigin: string,
  ): Promise<McpDoResult<RepoFileActionResult>>;
  listAuditCalls(
    query: AuditQueryOptions,
    allowedServers?: readonly string[],
  ): Promise<{ calls: AuditCallEntry[] }>;
  queryToolCatalog(
    userId: string,
    query: ToolCatalogQuery,
    selfOrigin: string,
    allowedServers?: readonly string[],
  ): Promise<McpDoResult<ToolCatalogResult>>;
  invokeTool(
    userId: string,
    input: RpcCallInput,
    selfOrigin: string,
    caller?: {
      readonly deviceId?: string;
      readonly allowedServers?: readonly string[];
      readonly requestMeta?: SessionRequestMeta;
    },
  ): Promise<McpDoResult<McpToolCallResult>>;
  fetch?(request: Request): Promise<Response>;
}

export interface McpSelfAuthContext {
  readonly userId: string;
  readonly deviceId?: string;
  readonly allowedServers?: readonly string[];
  readonly allowedSkills?: readonly string[];
  readonly allowedWorkspaces?: readonly string[];
  readonly stub: McpSelfAccountStub;
}
