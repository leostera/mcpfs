export type AppCategoryId =
  | "cloud"
  | "observability"
  | "developer"
  | "ai-data"
  | "productivity"
  | "design"
  | "comms"
  | "finance"
  | "security";

export type AppAuthMode = "oauth" | "instant" | "bearer";

/** Compact tuple form used by the hand-curated and generated catalog tables. */
export type RawCatalogTuple = readonly [
  id: string,
  title: string,
  category: AppCategoryId,
  host: string,
  path: string,
  auth: AppAuthMode,
  badge: string,
  color: string,
  description: string,
  logoUrl?: string,
];

/** Hosted search profiles that require a positive credential signal before discovery. */
export function requiresSearchApiKey(entry?: { readonly auth: AppAuthMode; readonly id?: string } | null): boolean {
  return entry?.auth === "bearer" &&
    (entry.id === "kagi" || entry.id === "linkup" || entry.id === "perplexity");
}

export const MCPFS_CDN_HOST = "cdn.mcpfs.xyz";

export interface CuratedAppEntry {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly category: AppCategoryId;
  readonly host: string;
  readonly path: string;
  readonly auth: AppAuthMode;
  readonly badge: string;
  readonly color: string;
  readonly logoUrl: string;
  readonly description: string;
}

export interface SerializedCatalogEntry extends CuratedAppEntry {
  readonly url: string;
  readonly normalizedUrl: string;
}

export type CatalogCategoryCounts = Readonly<Record<"all" | AppCategoryId, number>>;

export interface CatalogPageResponse {
  readonly version: string;
  readonly items: readonly SerializedCatalogEntry[];
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly counts: CatalogCategoryCounts;
}

export const APP_CATEGORIES: ReadonlyArray<{ readonly id: AppCategoryId; readonly label: string }> =
  [
    { id: "cloud", label: "Cloud & Infra" },
    { id: "observability", label: "Observability" },
    { id: "developer", label: "Code & Dev Tools" },
    { id: "ai-data", label: "AI, Search & Data" },
    { id: "productivity", label: "Productivity" },
    { id: "design", label: "Design & Media" },
    { id: "comms", label: "Comms & CRM" },
    { id: "finance", label: "Payments & Finance" },
    { id: "security", label: "Security & Identity" },
  ];

const APP_CATEGORY_ID_SET: ReadonlySet<string> = new Set(APP_CATEGORIES.map((c) => c.id));

export function isAppCategoryId(value: string): value is AppCategoryId {
  return APP_CATEGORY_ID_SET.has(value);
}

export function buildCatalogLogoUrl(id: string, ext: "png" | "svg" = "png"): string {
  return `https://${MCPFS_CDN_HOST}/logos/${id}.${ext}`;
}

export function buildCatalogServerUrl(entry: Pick<CuratedAppEntry, "host" | "path">): string {
  return `https://${entry.host}${entry.path}`;
}

/**
 * Normalize an MCP endpoint URL for reliable grouping across multiple connections
 * (e.g. "https://api.githubcopilot.com/mcp/" and "https://api.githubcopilot.com/mcp"
 * both group under the GitHub app card).
 */
export function normalizeMcpUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    const protocol = parsed.protocol.toLowerCase();
    const hostname = parsed.hostname.toLowerCase();
    const isDefaultPort =
      (protocol === "https:" && (parsed.port === "" || parsed.port === "443")) ||
      (protocol === "http:" && (parsed.port === "" || parsed.port === "80"));
    const host = isDefaultPort ? hostname : `${hostname}:${parsed.port}`;
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${protocol}//${host}${pathname}${parsed.search}`;
  } catch {
    return raw.trim().replace(/\/+$/, "").toLowerCase();
  }
}

export function suggestNextConnectionAlias(
  baseName: string,
  existingNames: readonly string[],
): string {
  const taken = new Set(existingNames.map((n) => n.toLowerCase()));
  const clean = baseName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "app";
  if (!taken.has(clean)) return clean;
  const workAlias = `${clean}-work`;
  if (!taken.has(workAlias)) return workAlias;
  for (let i = 2; i < 100; i++) {
    const candidate = `${clean}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${clean}-${Date.now().toString(36).slice(-4)}`;
}

/**
 * True when a curated OAuth MCP server was saved as `ready` without any OAuth grant
 * or custom auth headers (e.g. an upstream whose `initialize`/`tools/list` answered
 * HTTP 200 unauthenticated while `tools/call` requires OAuth).
 */
export function serverNeedsOAuthSignIn(srv: {
  readonly kind?: string;
  readonly status?: string;
  readonly hasOAuth?: boolean;
  readonly hasHeaders: boolean;
  readonly curated?: Pick<CuratedAppEntry, "auth">;
}): boolean {
  return (
    (srv.kind ?? "mcp") === "mcp" &&
    srv.curated?.auth === "oauth" &&
    !srv.hasOAuth &&
    !srv.hasHeaders &&
    (srv.status === undefined || srv.status === "ready")
  );
}
