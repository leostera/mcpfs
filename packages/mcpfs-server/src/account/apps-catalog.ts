export type AppCategoryId = "developer" | "productivity" | "design" | "ai-data";

export interface CuratedAppEntry {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly category: AppCategoryId;
  readonly host: string;
  readonly path: string;
  readonly auth: "oauth" | "instant";
  readonly badge: string;
  readonly color: string;
  readonly iconSvg: string;
  readonly description: string;
}

export const APP_CATEGORIES: ReadonlyArray<{ readonly id: AppCategoryId; readonly label: string }> = [
  { id: "developer", label: "Developer" },
  { id: "productivity", label: "Productivity" },
  { id: "design", label: "Design" },
  { id: "ai-data", label: "AI & Data" },
];

export const CURATED_MCP_APPS: readonly CuratedAppEntry[] = [
  {
    id: "cloudflare",
    name: "cloudflare",
    title: "Cloudflare",
    category: "developer",
    host: "mcp.cloudflare.com",
    path: "/mcp",
    auth: "oauth",
    badge: "CF",
    color: "#f38020",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H7a4 4 0 0 1-.4-7.98A5.5 5.5 0 0 1 17.3 9.2 3.5 3.5 0 0 1 17.5 19Z"/></svg>',
    description: "Manage Workers, DNS, R2, D1, KV, and zones across your account.",
  },
  {
    id: "cloudflare-docs",
    name: "cloudflare-docs",
    title: "Cloudflare Docs",
    category: "developer",
    host: "docs.mcp.cloudflare.com",
    path: "/mcp",
    auth: "instant",
    badge: "CD",
    color: "#d96b14",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg>',
    description: "Search official Cloudflare product documentation instantly.",
  },
  {
    id: "linear",
    name: "linear",
    title: "Linear",
    category: "productivity",
    host: "mcp.linear.app",
    path: "/mcp",
    auth: "oauth",
    badge: "LN",
    color: "#5e6ad2",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M5.6 15.6 8.4 18.4"/><path d="M4.2 11.8 12.2 19.8"/><path d="M6.4 7.6 16.4 17.6"/></svg>',
    description: "Search, create, and update issues, projects, and cycles.",
  },
  {
    id: "github",
    name: "github",
    title: "GitHub",
    category: "developer",
    host: "api.githubcopilot.com",
    path: "/mcp/",
    auth: "oauth",
    badge: "GH",
    color: "#24292f",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M6 9v6"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>',
    description: "Browse repositories, pull requests, issues, and Actions.",
  },
  {
    id: "sentry",
    name: "sentry",
    title: "Sentry",
    category: "developer",
    host: "mcp.sentry.dev",
    path: "/mcp",
    auth: "oauth",
    badge: "SN",
    color: "#362d59",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 21 19H3Z"/><path d="M12 10v4"/><path d="M12 17h.01"/></svg>',
    description: "Inspect error groups, stack traces, and releases.",
  },
  {
    id: "stripe",
    name: "stripe",
    title: "Stripe",
    category: "developer",
    host: "mcp.stripe.com",
    path: "/mcp",
    auth: "oauth",
    badge: "ST",
    color: "#635bff",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg>',
    description: "Query customers, payments, invoices, and subscriptions.",
  },
  {
    id: "notion",
    name: "notion",
    title: "Notion",
    category: "productivity",
    host: "mcp.notion.com",
    path: "/mcp",
    auth: "oauth",
    badge: "NT",
    color: "#1f1f1f",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 16V8l6 8V8"/></svg>',
    description: "Search pages, read notes, and update databases.",
  },
  {
    id: "figma",
    name: "figma",
    title: "Figma",
    category: "design",
    host: "mcp.figma.com",
    path: "/mcp",
    auth: "oauth",
    badge: "FG",
    color: "#a259ff",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h3v6H9a3 3 0 0 1 0-6Z"/><path d="M12 3h3a3 3 0 0 1 0 6h-3V3Z"/><path d="M9 9h3v6H9a3 3 0 0 1 0-6Z"/><circle cx="15" cy="12" r="3"/><path d="M9 15h3v3a3 3 0 1 1-3-3Z"/></svg>',
    description: "Inspect design files, components, and variables.",
  },
  {
    id: "huggingface",
    name: "huggingface",
    title: "Hugging Face",
    category: "ai-data",
    host: "huggingface.co",
    path: "/mcp",
    auth: "oauth",
    badge: "HF",
    color: "#e09f1f",
    iconSvg:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><path d="M9 9h.01"/><path d="M15 9h.01"/></svg>',
    description: "Explore models, datasets, Spaces, and research papers.",
  },
];

export function buildCatalogServerUrl(entry: CuratedAppEntry): string {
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

export function findCuratedAppByUrl(rawUrl: string): CuratedAppEntry | null {
  const target = normalizeMcpUrl(rawUrl);
  for (const entry of CURATED_MCP_APPS) {
    if (normalizeMcpUrl(buildCatalogServerUrl(entry)) === target) {
      return entry;
    }
  }
  return null;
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

export function serializeCatalogForClient(): Array<{
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly category: AppCategoryId;
  readonly url: string;
  readonly normalizedUrl: string;
  readonly host: string;
  readonly auth: "oauth" | "instant";
  readonly badge: string;
  readonly color: string;
  readonly iconSvg: string;
  readonly description: string;
}> {
  return CURATED_MCP_APPS.map((entry) => {
    const url = buildCatalogServerUrl(entry);
    return {
      id: entry.id,
      name: entry.name,
      title: entry.title,
      category: entry.category,
      url,
      normalizedUrl: normalizeMcpUrl(url),
      host: entry.host,
      auth: entry.auth,
      badge: entry.badge,
      color: entry.color,
      iconSvg: entry.iconSvg,
      description: entry.description,
    };
  });
}
