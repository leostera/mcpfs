export type ResourceMode = "static" | "dynamic";

export interface UpstreamServerConfig {
  readonly name: string;
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly resourceMode: ResourceMode;
  readonly staticResources: readonly string[];
  readonly resources: readonly string[];
}

export interface BundleConfig {
  readonly bundle: string;
  readonly servers: readonly UpstreamServerConfig[];
  readonly updatedAt: string;
}

export interface McpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
}

export interface McpResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly size?: number;
}

export interface McpResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
  readonly [key: string]: unknown;
}

export interface McpToolCallResult {
  readonly content: readonly McpContentBlock[];
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}

export interface McpResourceContent {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text?: string;
  readonly blob?: string;
}

export interface MaterializedResource {
  readonly resource: McpResource;
  readonly mode: "static" | "dynamic";
  readonly content?: Uint8Array;
  readonly mimeType?: string;
}

export interface DiscoveredServer {
  readonly name: string;
  readonly url: string;
  readonly tools: readonly McpTool[];
  readonly resources: readonly MaterializedResource[];
  readonly resourceTemplates: readonly McpResourceTemplate[];
}

export interface ProjectedFile {
  readonly path: string;
  readonly content: Uint8Array;
  readonly executable: boolean;
}

export interface SyncSummary {
  readonly servers: number;
  readonly tools: number;
  readonly staticResources: number;
  readonly dynamicResources: number;
  readonly resourceTemplates: number;
  readonly skills: number;
  readonly files: number;
}

export interface SyncRecord {
  readonly repo: string;
  readonly remote: string;
  readonly commit: string;
  readonly changed: boolean;
  readonly syncedAt: string;
  readonly summary: SyncSummary;
}

export interface GatewayTokenRecord {
  readonly id: string;
  readonly hash: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

const VALID_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export function parseValidName(raw: string, label: string): string {
  if (!VALID_NAME_RE.test(raw)) {
    throw new HttpError(
      400,
      `Invalid ${label} "${raw}": must start with a letter or digit and use only [A-Za-z0-9._-] (max 63 chars)`,
    );
  }
  return raw;
}

export function parseBundleConfigInput(bundle: string, raw: unknown): BundleConfig {
  const validBundle = parseValidName(bundle, "bundle name");
  if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { servers?: unknown }).servers)) {
    throw new HttpError(400, "Body must be an object with a 'servers' array");
  }

  const rawServers = (raw as { servers: unknown[] }).servers;
  if (rawServers.length === 0) {
    throw new HttpError(400, "At least one upstream MCP server is required");
  }

  const seenNames = new Set<string>();
  const servers: UpstreamServerConfig[] = rawServers.map((item, idx) => {
    if (typeof item !== "object" || item === null) {
      throw new HttpError(400, `servers[${idx}] must be an object`);
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== "string") {
      throw new HttpError(400, `servers[${idx}].name must be a string`);
    }
    const name = parseValidName(obj.name, `servers[${idx}].name`);
    if (seenNames.has(name)) {
      throw new HttpError(400, `Duplicate server name "${name}"`);
    }
    seenNames.add(name);

    if (typeof obj.url !== "string") {
      throw new HttpError(400, `servers[${idx}].url must be a string`);
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(obj.url);
    } catch {
      throw new HttpError(400, `servers[${idx}].url is not a valid URL`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new HttpError(400, `servers[${idx}].url must use http:// or https://`);
    }

    let headers: Record<string, string> | undefined;
    if (obj.headers !== undefined) {
      if (typeof obj.headers !== "object" || obj.headers === null || Array.isArray(obj.headers)) {
        throw new HttpError(400, `servers[${idx}].headers must be a string map`);
      }
      headers = {};
      for (const [k, v] of Object.entries(obj.headers as Record<string, unknown>)) {
        if (typeof v !== "string") {
          throw new HttpError(400, `servers[${idx}].headers["${k}"] must be a string`);
        }
        headers[k] = v;
      }
    }

    const resourceMode: ResourceMode =
      obj.resourceMode === undefined
        ? "dynamic"
        : obj.resourceMode === "static" || obj.resourceMode === "dynamic"
          ? obj.resourceMode
          : (() => {
              throw new HttpError(400, `servers[${idx}].resourceMode must be "static" or "dynamic"`);
            })();

    const staticResources = parseStringList(obj.staticResources, `servers[${idx}].staticResources`);
    const resources = parseStringList(obj.resources, `servers[${idx}].resources`);

    return {
      name,
      url: parsedUrl.toString(),
      ...(headers ? { headers } : {}),
      resourceMode,
      staticResources,
      resources,
    };
  });

  return {
    bundle: validBundle,
    servers,
    updatedAt: new Date().toISOString(),
  };
}

function parseStringList(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new HttpError(400, `${label} must be an array of strings`);
  }
  return [...value];
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "HttpError";
  }
}
