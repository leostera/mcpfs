export interface CuratedAppEntry {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly host: string;
  readonly path: string;
  readonly auth: "oauth" | "instant";
  readonly badge: string;
  readonly color: string;
  readonly description: string;
}

export const CURATED_MCP_APPS: readonly CuratedAppEntry[] = [
  {
    id: "cloudflare",
    name: "cloudflare",
    title: "Cloudflare",
    host: "mcp.cloudflare.com",
    path: "/mcp",
    auth: "oauth",
    badge: "CF",
    color: "#f38020",
    description: "Manage Workers, DNS, R2, D1, KV, and zones across your account.",
  },
  {
    id: "cloudflare-docs",
    name: "cloudflare-docs",
    title: "Cloudflare Docs",
    host: "docs.mcp.cloudflare.com",
    path: "/mcp",
    auth: "instant",
    badge: "CD",
    color: "#d96b14",
    description: "Search official Cloudflare product documentation instantly.",
  },
  {
    id: "linear",
    name: "linear",
    title: "Linear",
    host: "mcp.linear.app",
    path: "/mcp",
    auth: "oauth",
    badge: "LN",
    color: "#5e6ad2",
    description: "Search, create, and update issues, projects, and cycles.",
  },
  {
    id: "github",
    name: "github",
    title: "GitHub",
    host: "api.githubcopilot.com",
    path: "/mcp/",
    auth: "oauth",
    badge: "GH",
    color: "#24292f",
    description: "Browse repositories, pull requests, issues, and Actions.",
  },
  {
    id: "sentry",
    name: "sentry",
    title: "Sentry",
    host: "mcp.sentry.dev",
    path: "/mcp",
    auth: "oauth",
    badge: "SN",
    color: "#362d59",
    description: "Inspect error groups, stack traces, and releases.",
  },
  {
    id: "stripe",
    name: "stripe",
    title: "Stripe",
    host: "mcp.stripe.com",
    path: "/mcp",
    auth: "oauth",
    badge: "ST",
    color: "#635bff",
    description: "Query customers, payments, invoices, and subscriptions.",
  },
  {
    id: "notion",
    name: "notion",
    title: "Notion",
    host: "mcp.notion.com",
    path: "/mcp",
    auth: "oauth",
    badge: "NT",
    color: "#1f1f1f",
    description: "Search pages, read notes, and update databases.",
  },
  {
    id: "figma",
    name: "figma",
    title: "Figma",
    host: "mcp.figma.com",
    path: "/mcp",
    auth: "oauth",
    badge: "FG",
    color: "#a259ff",
    description: "Inspect design files, components, and variables.",
  },
  {
    id: "huggingface",
    name: "huggingface",
    title: "Hugging Face",
    host: "huggingface.co",
    path: "/mcp",
    auth: "oauth",
    badge: "HF",
    color: "#e09f1f",
    description: "Explore models, datasets, Spaces, and research papers.",
  },
];

export function buildCatalogServerUrl(entry: CuratedAppEntry): string {
  return `https://${entry.host}${entry.path}`;
}

export function serializeCatalogForClient(): Array<{
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly auth: "oauth" | "instant";
  readonly badge: string;
  readonly color: string;
  readonly description: string;
}> {
  return CURATED_MCP_APPS.map((entry) => ({
    id: entry.id,
    name: entry.name,
    title: entry.title,
    url: buildCatalogServerUrl(entry),
    host: entry.host,
    auth: entry.auth,
    badge: entry.badge,
    color: entry.color,
    description: entry.description,
  }));
}
