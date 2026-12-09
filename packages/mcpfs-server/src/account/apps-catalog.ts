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
  readonly iconSvg: string;
  readonly description: string;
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

const ICON_CLOUD =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H7a4 4 0 0 1-.4-7.98A5.5 5.5 0 0 1 17.3 9.2 3.5 3.5 0 0 1 17.5 19Z"/></svg>';
const ICON_BOOK =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg>';
const ICON_LINEAR =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M5.6 15.6 8.4 18.4"/><path d="M4.2 11.8 12.2 19.8"/><path d="M6.4 7.6 16.4 17.6"/></svg>';
const ICON_GIT =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M6 9v6"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>';
const ICON_ALERT =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 21 19H3Z"/><path d="M12 10v4"/><path d="M12 17h.01"/></svg>';
const ICON_CARD =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg>';
const ICON_NOTION =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 16V8l6 8V8"/></svg>';
const ICON_FIGMA =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h3v6H9a3 3 0 0 1 0-6Z"/><path d="M12 3h3a3 3 0 0 1 0 6h-3V3Z"/><path d="M9 9h3v6H9a3 3 0 0 1 0-6Z"/><circle cx="15" cy="12" r="3"/><path d="M9 15h3v3a3 3 0 1 1-3-3Z"/></svg>';
const ICON_SMILE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><path d="M9 9h.01"/><path d="M15 9h.01"/></svg>';
const ICON_DB =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/></svg>';
const ICON_SERVER =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><path d="M6 7h.01"/><path d="M6 17h.01"/></svg>';
const ICON_ACTIVITY =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>';
const ICON_CHART =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/></svg>';
const ICON_CODE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/></svg>';
const ICON_TERMINAL =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m4 17 6-6-6-6"/><path d="M12 19h8"/></svg>';
const ICON_SEARCH =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>';
const ICON_SPARKLES =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2Z"/></svg>';
const ICON_GLOBE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18"/><path d="M12 3a14 14 0 0 0 0 18"/></svg>';
const ICON_CHECK =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="m9 12 2 2 4-4"/></svg>';
const ICON_FOLDER =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';
const ICON_ZAP =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8Z"/></svg>';
const ICON_MIC =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="11" rx="3"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/></svg>';
const ICON_VIDEO =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="14" height="12" rx="2"/><path d="m22 8-6 4 6 4V8Z"/></svg>';
const ICON_CALENDAR =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/></svg>';
const ICON_LAYERS =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 2 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/></svg>';
const ICON_PALETTE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="9" cy="10" r="1"/><circle cx="15" cy="10" r="1"/><circle cx="12" cy="7" r="1"/><circle cx="9" cy="14" r="1"/></svg>';
const ICON_IMAGE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>';
const ICON_MESSAGE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/></svg>';
const ICON_MAIL =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>';
const ICON_USERS =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="7" r="4"/><path d="M3 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/><path d="M21 21v-2a4 4 0 0 0-3-3.85"/></svg>';
const ICON_SHIELD =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/></svg>';
const ICON_KEY =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>';
const ICON_MAP =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-6-5.7-6-10a6 6 0 1 1 12 0c0 4.3-6 10-6 10Z"/><circle cx="12" cy="11" r="2"/></svg>';
const ICON_FILE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>';
const ICON_BOX =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>';
const ICON_PHONE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2A19.79 19.79 0 0 1 3.09 5.18 2 2 0 0 1 5.07 3h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L9.09 10.9a16 16 0 0 0 4 4l1.27-1.23a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92Z"/></svg>';
const ICON_FLAG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1Z"/><path d="M4 22v-7"/></svg>';
const ICON_TREND =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 7-8.5 8.5-5-5L2 17"/><path d="M16 7h6v6"/></svg>';

type RawCatalogTuple = readonly [
  id: string,
  title: string,
  category: AppCategoryId,
  host: string,
  path: string,
  auth: AppAuthMode,
  badge: string,
  color: string,
  iconSvg: string,
  description: string,
];

function toEntry(tuple: RawCatalogTuple): CuratedAppEntry {
  const [id, title, category, host, path, auth, badge, color, iconSvg, description] = tuple;
  return { id, name: id, title, category, host, path, auth, badge, color, iconSvg, description };
}

/**
 * Featured flagship servers appear first; the remaining verified entries are
 * sorted alphabetically by title for fast scanning across categories.
 */
const FEATURED_ENTRIES: readonly RawCatalogTuple[] = [
  ["cloudflare", "Cloudflare", "cloud", "mcp.cloudflare.com", "/mcp", "oauth", "CF", "#f38020", ICON_CLOUD,
    "Manage Workers, DNS, R2, D1, KV, and zones across your account."],
  ["cloudflare-docs", "Cloudflare Docs", "cloud", "docs.mcp.cloudflare.com", "/mcp", "instant", "CD", "#d96b14", ICON_BOOK,
    "Search official Cloudflare product documentation instantly."],
  ["github", "GitHub", "developer", "api.githubcopilot.com", "/mcp/", "oauth", "GH", "#24292f", ICON_GIT,
    "Browse repositories, pull requests, issues, and Actions."],
  ["linear", "Linear", "developer", "mcp.linear.app", "/mcp", "oauth", "LN", "#5e6ad2", ICON_LINEAR,
    "Search, create, and update issues, projects, and cycles."],
  ["sentry", "Sentry", "observability", "mcp.sentry.dev", "/mcp", "oauth", "SN", "#362d59", ICON_ALERT,
    "Inspect error groups, stack traces, and releases."],
  ["stripe", "Stripe", "finance", "mcp.stripe.com", "/", "oauth", "ST", "#635bff", ICON_CARD,
    "Query customers, payments, invoices, and subscriptions."],
  ["notion", "Notion", "productivity", "mcp.notion.com", "/mcp", "oauth", "NT", "#1f1f1f", ICON_NOTION,
    "Search pages, read notes, and update databases."],
  ["figma", "Figma", "design", "mcp.figma.com", "/mcp", "oauth", "FG", "#a259ff", ICON_FIGMA,
    "Inspect design files, components, and variables."],
  ["huggingface", "Hugging Face", "ai-data", "huggingface.co", "/mcp", "oauth", "HF", "#c98812", ICON_SMILE,
    "Explore models, datasets, Spaces, and research papers."],
  ["vercel", "Vercel", "cloud", "mcp.vercel.com", "/", "oauth", "VC", "#111111", ICON_SERVER,
    "Deploy projects, inspect build logs, and manage domains."],
  ["supabase", "Supabase", "cloud", "mcp.supabase.com", "/mcp", "oauth", "SB", "#249361", ICON_DB,
    "Manage Postgres databases, migrations, edge functions, and auth."],
  ["neon", "Neon", "cloud", "mcp.neon.tech", "/mcp", "oauth", "NE", "#0f8a5f", ICON_DB,
    "Create branches, run SQL queries, and manage serverless Postgres."],
  ["datadog", "Datadog", "observability", "mcp.datadoghq.com", "/api/unstable/mcp-server/mcp", "oauth", "DD", "#632ca6", ICON_ACTIVITY,
    "Query logs, metrics, APM traces, monitors, and incidents."],
  ["posthog", "PostHog", "observability", "mcp.posthog.com", "/mcp", "oauth", "PH", "#1d4ed8", ICON_CHART,
    "Query product analytics, feature flags, errors, and experiments."],
  ["atlassian", "Atlassian", "developer", "mcp.atlassian.com", "/v2/mcp", "oauth", "AT", "#0052cc", ICON_LAYERS,
    "Search and update Jira issues, Confluence pages, and Compass."],
  ["slack", "Slack", "comms", "mcp.slack.com", "/mcp", "oauth", "SL", "#4a154b", ICON_MESSAGE,
    "Search channels, read threads, and post messages across workspaces."],
  ["context7", "Context7", "developer", "mcp.context7.com", "/mcp", "instant", "C7", "#1f2937", ICON_BOOK,
    "Fetch version-accurate documentation and code examples for libraries."],
  ["deepwiki", "DeepWiki", "developer", "mcp.deepwiki.com", "/mcp", "instant", "DW", "#3b5bfd", ICON_BOOK,
    "Query generated architecture docs and wikis for public GitHub repos."],
  ["exa", "Exa", "ai-data", "mcp.exa.ai", "/mcp", "instant", "EX", "#1f40ed", ICON_SEARCH,
    "Run neural web search, code search, and live page crawling."],
];

const DIRECTORY_ENTRIES: readonly RawCatalogTuple[] = [
  ["ahrefs", "Ahrefs", "ai-data", "api.ahrefs.com", "/mcp/mcp", "oauth", "AH", "#1a56db", ICON_TREND,
    "Analyze backlinks, organic keywords, site audits, and traffic."],
  ["airtable", "Airtable", "productivity", "mcp.airtable.com", "/mcp", "oauth", "AR", "#1877c9", ICON_DB,
    "Query bases, inspect schemas, and create or update table records."],
  ["airwallex", "Airwallex", "finance", "mcp.airwallex.com", "/mcp", "oauth", "AW", "#612fff", ICON_CARD,
    "Manage global payments, FX transfers, cards, and accounts."],
  ["aiven", "Aiven", "cloud", "mcp.aiven.live", "/mcp", "oauth", "AV", "#e14130", ICON_SERVER,
    "Manage hosted PostgreSQL, Kafka, ClickHouse, and Valkey services."],
  ["alchemy", "Alchemy", "finance", "mcp.alchemy.com", "/mcp", "oauth", "AL", "#2563eb", ICON_BOX,
    "Query on-chain balances, NFTs, transactions, and smart contracts."],
  ["algolia", "Algolia", "developer", "mcp.algolia.com", "/mcp", "oauth", "AG", "#003dff", ICON_SEARCH,
    "Search indices, inspect relevance rules, and manage Algolia apps."],
  ["algolia-docsearch", "Algolia DocSearch", "developer", "docsearch-mcp.algolia.com", "/mcp", "instant", "AD", "#2152ff", ICON_BOOK,
    "Search open-source technical documentation indexed by DocSearch."],
  ["alpha-vantage", "Alpha Vantage", "finance", "mcp.alphavantage.co", "/mcp", "oauth", "AV", "#0d6efd", ICON_TREND,
    "Retrieve real-time and historical stocks, forex, and crypto data."],
  ["amplitude", "Amplitude", "ai-data", "mcp.amplitude.com", "/mcp", "oauth", "AM", "#1e61f0", ICON_CHART,
    "Explore product funnels, cohorts, charts, and user behavior."],
  ["apify", "Apify", "ai-data", "mcp.apify.com", "/", "oauth", "AP", "#00856f", ICON_GLOBE,
    "Run web scrapers, crawlers, and automation Actors from Apify Store."],
  ["apiiro", "Apiiro", "security", "mcp.apiiro.com", "/mcp", "oauth", "AI", "#2c3e8c", ICON_SHIELD,
    "Detect code security risks, exposed secrets, and vulnerable packages."],
  ["apollo-graphql", "Apollo GraphQL", "developer", "mcp.apollographql.com", "/", "oauth", "AQ", "#311c87", ICON_CODE,
    "Inspect GraphOS supergraphs, schemas, operations, and proposals."],
  ["apollo-io", "Apollo.io", "comms", "mcp.apollo.io", "/mcp", "oauth", "AO", "#1f2937", ICON_USERS,
    "Prospect B2B contacts, enrich accounts, and manage sales sequences."],
  ["appwrite", "Appwrite", "cloud", "mcp.appwrite.io", "/", "oauth", "AW", "#fd366e", ICON_SERVER,
    "Manage Appwrite databases, auth users, storage buckets, and functions."],
  ["asana", "Asana", "productivity", "mcp.asana.com", "/v2/mcp", "oauth", "AS", "#e05263", ICON_CHECK,
    "Search, create, and update Asana tasks, projects, and goals."],
  ["assemblyai", "AssemblyAI", "ai-data", "mcp.assemblyai.com", "/mcp", "oauth", "AA", "#1c3faa", ICON_MIC,
    "Transcribe audio, run speaker diarization, and analyze speech."],
  ["astro-docs", "Astro Docs", "developer", "mcp.docs.astro.build", "/mcp", "instant", "AS", "#bc52ee", ICON_BOOK,
    "Search official Astro framework guides and API references."],
  ["atlan", "Atlan", "ai-data", "mcp.atlan.com", "/mcp", "oauth", "AT", "#2026d2", ICON_DB,
    "Discover cataloged data assets, lineage graphs, and glossary terms."],
  ["attio", "Attio", "comms", "mcp.attio.com", "/mcp", "oauth", "AT", "#18181b", ICON_USERS,
    "Search records, deals, notes, and lists in your Attio CRM."],
  ["aws-knowledge", "AWS Knowledge", "cloud", "knowledge-mcp.global.api.aws", "/", "instant", "AW", "#c97214", ICON_CLOUD,
    "Search official AWS documentation, architecture guidance, and APIs."],
  ["axiom", "Axiom", "observability", "mcp.axiom.co", "/mcp", "oauth", "AX", "#171717", ICON_ACTIVITY,
    "Run APL queries over event datasets, logs, and anomaly monitors."],
  ["azure-devops", "Azure DevOps", "cloud", "mcp.dev.azure.com", "/", "oauth", "AZ", "#0078d4", ICON_GIT,
    "Manage Azure Repos, work items, pipelines, and pull requests."],
  ["basecamp", "Basecamp", "productivity", "mcp.basecamp.com", "/mcp", "oauth", "BC", "#1d8f4e", ICON_CHECK,
    "Read and update Basecamp projects, to-do lists, and message boards."],
  ["better-stack", "Better Stack", "observability", "mcp.betterstack.com", "/", "oauth", "BS", "#2563eb", ICON_ACTIVITY,
    "Inspect uptime monitors, on-call incidents, and structured logs."],
  ["bigdata", "Bigdata.com", "ai-data", "mcp.bigdata.com", "/", "oauth", "BD", "#1e3a8a", ICON_SEARCH,
    "Search financial filings, earnings transcripts, and market news."],
  ["bitrise", "Bitrise", "developer", "mcp.bitrise.io", "/", "oauth", "BR", "#683d87", ICON_TERMINAL,
    "Inspect mobile CI/CD builds, workflows, artifacts, and test results."],
  ["box", "Box", "productivity", "mcp.box.com", "/", "oauth", "BX", "#0061d5", ICON_FOLDER,
    "Search enterprise files, folders, and metadata stored in Box."],
  ["browserbase", "Browserbase", "ai-data", "mcp.browserbase.com", "/mcp", "bearer", "BB", "#c23b22", ICON_GLOBE,
    "Launch cloud browser sessions to navigate, act, and extract web data."],
  ["browserless", "Browserless", "ai-data", "mcp.browserless.io", "/mcp", "oauth", "BL", "#2b3a67", ICON_GLOBE,
    "Automate headless browsers for scraping, screenshots, and PDFs."],
  ["browserstack", "BrowserStack", "developer", "mcp.browserstack.com", "/mcp", "oauth", "BS", "#c94a18", ICON_GLOBE,
    "Inspect cross-browser test runs, logs, and device test results."],
  ["bugsnag", "BugSnag", "observability", "bugsnag.mcp.smartbear.com", "/mcp", "oauth", "BG", "#4949e4", ICON_ALERT,
    "Triage application crashes, stability scores, and error events."],
  ["buildkite", "Buildkite", "developer", "mcp.buildkite.com", "/mcp", "oauth", "BK", "#148f5c", ICON_TERMINAL,
    "Inspect CI pipelines, builds, job logs, and test analytics."],
  ["cal-com", "Cal.com", "productivity", "mcp.cal.com", "/mcp", "oauth", "CA", "#18181b", ICON_CALENDAR,
    "Check availability, manage event types, and schedule bookings."],
  ["calendly", "Calendly", "productivity", "mcp.calendly.com", "/", "oauth", "CL", "#006bff", ICON_CALENDAR,
    "List scheduled events, invitees, and availability links."],
  ["canva", "Canva", "design", "mcp.canva.com", "/mcp", "oauth", "CV", "#00a3ad", ICON_PALETTE,
    "Search, generate, export, and manage Canva designs and folders."],
  ["checkout-com", "Checkout.com", "finance", "mcp.checkout.com", "/", "oauth", "CK", "#1860e8", ICON_CARD,
    "Inspect payment operations, refunds, payment links, and API docs."],
  ["circleback", "Circleback", "productivity", "circleback.ai", "/api/mcp", "oauth", "CB", "#334155", ICON_MIC,
    "Search meeting notes, transcripts, and action items."],
  ["circleci", "CircleCI", "developer", "mcp.circleci.com", "/v1/mcp", "oauth", "CC", "#1f2937", ICON_TERMINAL,
    "Diagnose pipeline failures, flaky tests, and build configurations."],
  ["clerk", "Clerk", "security", "mcp.clerk.com", "/mcp", "oauth", "CK", "#6c47ff", ICON_KEY,
    "Manage Clerk applications, users, auth sessions, and SDK snippets."],
  ["clickhouse", "ClickHouse", "ai-data", "mcp.clickhouse.cloud", "/mcp", "oauth", "CH", "#b8860b", ICON_DB,
    "Run analytical SQL queries against ClickHouse Cloud clusters."],
  ["clickup", "ClickUp", "productivity", "mcp.clickup.com", "/mcp", "oauth", "CU", "#7b68ee", ICON_CHECK,
    "Search and update ClickUp tasks, spaces, lists, and docs."],
  ["close-crm", "Close CRM", "comms", "mcp.close.com", "/mcp", "oauth", "CL", "#2563eb", ICON_USERS,
    "Query leads, opportunities, calls, and pipeline activities."],
  ["cloudflare-ai-gateway", "Cloudflare AI Gateway", "cloud", "ai-gateway.mcp.cloudflare.com", "/mcp", "oauth", "AG", "#e07016", ICON_SPARKLES,
    "Inspect AI Gateway logs, prompts, responses, and usage metrics."],
  ["cloudflare-audit-logs", "Cloudflare Audit Logs", "security", "auditlogs.mcp.cloudflare.com", "/mcp", "oauth", "AL", "#d46510", ICON_SHIELD,
    "Query account audit logs and generate compliance reports."],
  ["cloudflare-autorag", "Cloudflare AutoRAG", "cloud", "autorag.mcp.cloudflare.com", "/mcp", "oauth", "AR", "#e6771c", ICON_SEARCH,
    "Search and query Cloudflare AutoRAG knowledge indexes."],
  ["cloudflare-blog", "Cloudflare Blog", "cloud", "blog.mcp.cloudflare.com", "/mcp", "instant", "CB", "#c96212", ICON_BOOK,
    "Search and read engineering posts from the Cloudflare Blog."],
  ["cloudflare-browser", "Cloudflare Browser Rendering", "cloud", "browser.mcp.cloudflare.com", "/mcp", "oauth", "BR", "#eb7a1e", ICON_GLOBE,
    "Render web pages, convert to Markdown, and capture screenshots."],
  ["cloudflare-casb", "Cloudflare One CASB", "security", "casb.mcp.cloudflare.com", "/mcp", "oauth", "CS", "#c75b0e", ICON_SHIELD,
    "Identify SaaS security misconfigurations and policy findings."],
  ["cloudflare-containers", "Cloudflare Containers", "cloud", "containers.mcp.cloudflare.com", "/mcp", "oauth", "CT", "#f38020", ICON_BOX,
    "Spin up and manage isolated sandbox containers on Cloudflare."],
  ["cloudflare-dex", "Cloudflare DEX Analysis", "observability", "dex.mcp.cloudflare.com", "/mcp", "oauth", "DX", "#d96b14", ICON_ACTIVITY,
    "Analyze Digital Experience Monitoring fleet and app telemetry."],
  ["cloudflare-dns-analytics", "Cloudflare DNS Analytics", "cloud", "dns-analytics.mcp.cloudflare.com", "/mcp", "oauth", "DN", "#e37318", ICON_GLOBE,
    "Inspect DNS query volume, latency, and resolution errors."],
  ["cloudflare-graphql", "Cloudflare GraphQL", "cloud", "graphql.mcp.cloudflare.com", "/mcp", "oauth", "GQ", "#d96914", ICON_CHART,
    "Query Cloudflare network and zone analytics via GraphQL."],
  ["cloudflare-logpush", "Cloudflare Logpush", "observability", "logs.mcp.cloudflare.com", "/mcp", "oauth", "LP", "#cc6310", ICON_FILE,
    "Check Logpush job health, delivery errors, and configurations."],
  ["cloudflare-observability", "Cloudflare Observability", "observability", "observability.mcp.cloudflare.com", "/mcp", "oauth", "OB", "#e8781c", ICON_ACTIVITY,
    "Query Workers logs, traces, invocations, and error analytics."],
  ["cloudflare-radar", "Cloudflare Radar", "cloud", "radar.mcp.cloudflare.com", "/mcp", "oauth", "RD", "#f07c1c", ICON_TREND,
    "Explore global internet traffic, routing, attacks, and URL scans."],
  ["cloudflare-workers-bindings", "Cloudflare Workers Bindings", "cloud", "bindings.mcp.cloudflare.com", "/mcp", "oauth", "WB", "#f38020", ICON_SERVER,
    "Manage Workers scripts, KV namespaces, R2 buckets, and D1 databases."],
  ["cloudflare-workers-builds", "Cloudflare Workers Builds", "cloud", "builds.mcp.cloudflare.com", "/mcp", "oauth", "BD", "#de6e14", ICON_TERMINAL,
    "Inspect Workers CI/CD build logs, deployments, and status."],
  ["cloudinary-assets", "Cloudinary Assets", "design", "asset-management.mcp.cloudinary.com", "/mcp", "oauth", "CL", "#3448c5", ICON_IMAGE,
    "Upload, tag, transform, and search image and media assets."],
  ["cloudinary-video", "Cloudinary Video", "design", "video.mcp.cloudinary.com", "/mcp", "oauth", "CV", "#2a3ba8", ICON_VIDEO,
    "Transform, trim, transcribe, and manage video assets in Cloudinary."],
  ["cockroachdb", "CockroachDB", "cloud", "cockroachlabs.cloud", "/mcp", "oauth", "CR", "#6933ff", ICON_DB,
    "Inspect CockroachDB Cloud clusters, databases, and SQL telemetry."],
  ["coda", "Coda", "productivity", "coda.io", "/apis/mcp/v1", "oauth", "CD", "#e0533c", ICON_FILE,
    "Read and edit Coda docs, pages, tables, and structured rows."],
  ["coderabbit", "CodeRabbit", "developer", "mcp.coderabbit.ai", "/", "oauth", "CR", "#e5531a", ICON_CODE,
    "Review pull request feedback, summaries, and code quality findings."],
  ["codspeed", "CodSpeed", "observability", "mcp.codspeed.io", "/mcp", "oauth", "CS", "#d97706", ICON_ZAP,
    "Analyze continuous benchmark runs and CPU performance regressions."],
  ["cometchat", "CometChat", "comms", "mcp.cometchat.com", "/mcp", "oauth", "CC", "#6851d6", ICON_MESSAGE,
    "Search CometChat SDK docs and manage chat apps, users, and webhooks."],
  ["convex", "Convex", "cloud", "mcp.convex.dev", "/mcp", "oauth", "CX", "#c93c2b", ICON_DB,
    "Inspect Convex schemas, run queries, and access platform guides."],
  ["cortex", "Cortex", "developer", "mcp.cortex.io", "/mcp", "oauth", "CX", "#4f46e5", ICON_LAYERS,
    "Query service catalogs, ownership, scorecards, and reliability."],
  ["craft", "Craft", "productivity", "mcp.craft.do", "/my/mcp", "oauth", "CF", "#2563eb", ICON_FILE,
    "Search, read, and update Craft documents, folders, and daily notes."],
  ["cypress-cloud", "Cypress Cloud", "developer", "mcp.cypress.io", "/mcp", "oauth", "CY", "#1b8a5a", ICON_CHECK,
    "Inspect Cypress test runs, failures, flakes, and accessibility audits."],
  ["descript", "Descript", "design", "api.descript.com", "/v2/mcp", "oauth", "DS", "#2563eb", ICON_VIDEO,
    "Edit video and podcast projects, transcripts, and media clips."],
  ["digitalocean", "DigitalOcean", "cloud", "mcp.digitalocean.com", "/mcp", "oauth", "DO", "#0069ff", ICON_CLOUD,
    "Deploy and manage App Platform apps, Droplets, and databases."],
  ["discord", "Discord", "comms", "mcp.discord.com", "/mcp", "oauth", "DC", "#5865f2", ICON_MESSAGE,
    "Read channels, search messages, and interact with Discord servers."],
  ["dodo-payments", "Dodo Payments", "finance", "mcp.dodopayments.com", "/mcp", "oauth", "DP", "#18181b", ICON_CARD,
    "Manage products, subscriptions, invoices, and customer checkouts."],
  ["drata", "Drata", "security", "mcp.drata.com", "/mcp/", "oauth", "DR", "#0b67d4", ICON_SHIELD,
    "Check SOC 2 and ISO compliance controls, monitors, and evidence."],
  ["drawio", "draw.io", "productivity", "mcp.draw.io", "/mcp", "instant", "DI", "#d97706", ICON_LAYERS,
    "Generate editable diagrams from Mermaid, PlantUML, CSV, or XML."],
  ["dropbox", "Dropbox", "productivity", "mcp.dropbox.com", "/mcp", "oauth", "DB", "#0061ff", ICON_FOLDER,
    "Search, read, and organize files and shared folders in Dropbox."],
  ["dune", "Dune", "finance", "api.dune.com", "/mcp/v1", "oauth", "DN", "#e05a33", ICON_CHART,
    "Run blockchain analytics queries and inspect Dune dashboards."],
  ["egnyte", "Egnyte", "productivity", "mcp-server.egnyte.com", "/mcp", "oauth", "EG", "#00857c", ICON_FOLDER,
    "Search enterprise documents, permissions, and content governance."],
  ["elevenlabs", "ElevenLabs", "design", "api.us.elevenlabs.io", "/v1/mcp", "oauth", "EL", "#18181b", ICON_MIC,
    "Generate realistic speech, clone voices, and manage voice agents."],
  ["endoflife", "endoflife.ai", "developer", "mcp.endoflife.ai", "/", "instant", "EO", "#334155", ICON_CALENDAR,
    "Check end-of-life dates and LTS support windows for software stacks."],
  ["expo", "Expo", "developer", "mcp.expo.dev", "/mcp", "oauth", "EX", "#1c1917", ICON_TERMINAL,
    "Manage EAS builds, updates, React Native projects, and Expo docs."],
  ["fathom", "Fathom", "productivity", "api.fathom.ai", "/mcp", "oauth", "FT", "#0284c7", ICON_MIC,
    "Retrieve recorded meeting summaries, highlights, and transcripts."],
  ["fibery", "Fibery", "productivity", "mcp.fibery.io", "/mcp", "oauth", "FB", "#18181b", ICON_LAYERS,
    "Query and update Fibery workspaces, entities, and product docs."],
  ["firecrawl", "Firecrawl", "ai-data", "mcp.firecrawl.dev", "/v2/mcp", "bearer", "FC", "#ea580c", ICON_GLOBE,
    "Scrape, crawl, and extract clean Markdown or JSON from any website."],
  ["fireflies", "Fireflies.ai", "productivity", "api.fireflies.ai", "/mcp", "oauth", "FF", "#6d28d9", ICON_MIC,
    "Search meeting transcripts, summaries, action items, and soundbites."],
  ["framer", "Framer", "design", "mcp.framer.com", "/mcp", "oauth", "FR", "#0066ff", ICON_PALETTE,
    "Inspect and edit Framer projects, CMS collections, and layouts."],
  ["fullstory", "FullStory", "observability", "api.fullstory.com", "/mcp/fullstory", "oauth", "FS", "#7c3aed", ICON_ACTIVITY,
    "Analyze user sessions, funnels, rage clicks, and UX diagnostics."],
  ["gamma", "Gamma", "productivity", "mcp.gamma.app", "/mcp", "oauth", "GM", "#6366f1", ICON_LAYERS,
    "Generate and edit slide decks, documents, and web presentations."],
  ["gitlab", "GitLab", "developer", "gitlab.com", "/api/v4/mcp", "oauth", "GL", "#e24329", ICON_GIT,
    "Manage repositories, merge requests, issues, and CI/CD pipelines."],
  ["gong", "Gong", "comms", "mcp.gong.io", "/mcp", "oauth", "GN", "#7c2d9b", ICON_MIC,
    "Search sales calls, transcripts, deal intelligence, and trackers."],
  ["google-bigquery", "Google BigQuery", "ai-data", "bigquery.googleapis.com", "/mcp", "oauth", "BQ", "#4285f4", ICON_DB,
    "Inspect datasets, table schemas, and execute BigQuery SQL."],
  ["google-compute", "Google Compute Engine", "cloud", "compute.googleapis.com", "/mcp", "oauth", "GC", "#1a73e8", ICON_SERVER,
    "Inspect and manage Compute Engine VMs, disks, and networks."],
  ["google-gke", "Google GKE", "cloud", "container.googleapis.com", "/mcp", "oauth", "GK", "#2563eb", ICON_BOX,
    "Inspect and operate Google Kubernetes Engine clusters and node pools."],
  ["google-maps", "Google Maps", "ai-data", "mapstools.googleapis.com", "/mcp", "oauth", "GM", "#1e8e3e", ICON_MAP,
    "Ground locations with places search, routes, and weather data."],
  ["grafana", "Grafana", "observability", "mcp.grafana.com", "/mcp", "oauth", "GF", "#e05d19", ICON_CHART,
    "Query Prometheus metrics, Loki logs, dashboards, and alerts."],
  ["granola", "Granola", "productivity", "mcp.granola.ai", "/mcp", "oauth", "GR", "#2f6f4e", ICON_MIC,
    "Search and reference your Granola meeting notes and transcripts."],
  ["greptile", "Greptile", "developer", "api.greptile.com", "/mcp", "oauth", "GT", "#0f766e", ICON_CODE,
    "Search indexed codebases and review PR context with Greptile."],
  ["heroku", "Heroku", "cloud", "mcp.heroku.com", "/mcp", "oauth", "HK", "#6762a6", ICON_SERVER,
    "Manage Heroku apps, dynos, add-ons, releases, and logs."],
  ["honeycomb", "Honeycomb", "observability", "mcp.honeycomb.io", "/mcp", "oauth", "HC", "#d97706", ICON_ACTIVITY,
    "Run BubbleUp queries, inspect traces, SLOs, and board telemetry."],
  ["hostinger", "Hostinger", "cloud", "mcp.hostinger.com", "/", "oauth", "HS", "#673de6", ICON_SERVER,
    "Manage Hostinger domains, DNS records, hosting, and VPS servers."],
  ["hubspot", "HubSpot", "comms", "app.hubspot.com", "/mcp/v1/http", "oauth", "HS", "#e65c3a", ICON_USERS,
    "Query CRM contacts, companies, deals, tickets, and notes."],
  ["hunter", "Hunter.io", "comms", "mcp.hunter.io", "/mcp", "oauth", "HN", "#e04f26", ICON_MAIL,
    "Find and verify business email addresses and domain contacts."],
  ["icons8", "Icons8", "design", "mcp.icons8.com", "/mcp/", "oauth", "I8", "#1fb141", ICON_IMAGE,
    "Search and fetch SVG/PNG icons and illustrations from Icons8."],
  ["incident-io", "incident.io", "observability", "mcp.incident.io", "/mcp", "oauth", "IN", "#d9462f", ICON_ALERT,
    "Inspect active incidents, timelines, actions, and on-call schedules."],
  ["instantdb", "InstantDB", "cloud", "mcp.instantdb.com", "/mcp", "oauth", "ID", "#ea580c", ICON_DB,
    "Manage real-time InstantDB apps, schemas, permissions, and queries."],
  ["intercom", "Intercom", "comms", "mcp.intercom.com", "/mcp", "oauth", "IC", "#1f8ded", ICON_MESSAGE,
    "Search customer conversations, contacts, tickets, and help articles."],
  ["invideo", "invideo", "design", "mcp.invideo.io", "/mcp", "oauth", "IV", "#4f46e5", ICON_VIDEO,
    "Generate scripts and render AI videos from prompts."],
  ["jam", "Jam.dev", "developer", "mcp.jam.dev", "/mcp", "oauth", "JM", "#7c3aed", ICON_ALERT,
    "Inspect bug report recordings, console logs, and network traces."],
  ["javadocs", "Javadocs.dev", "developer", "www.javadocs.dev", "/mcp", "instant", "JD", "#b45309", ICON_BOOK,
    "Resolve Maven Central versions and read Java API documentation."],
  ["jina-ai", "Jina AI", "ai-data", "mcp.jina.ai", "/v1", "instant", "JN", "#0f766e", ICON_SEARCH,
    "Read URLs as clean Markdown, search the web, and rerank content."],
  ["jotform", "Jotform", "productivity", "mcp.jotform.com", "/", "oauth", "JF", "#e65c19", ICON_FILE,
    "Create forms, inspect submissions, and manage Jotform workflows."],
  ["jumpcloud", "JumpCloud", "security", "mcp.jumpcloud.com", "/v1", "oauth", "JC", "#008575", ICON_SHIELD,
    "Query directory users, devices, groups, and IT policies."],
  ["lambdatest", "LambdaTest", "developer", "mcp.lambdatest.com", "/mcp", "oauth", "LT", "#0284c7", ICON_GLOBE,
    "Run and debug cross-browser and mobile app tests in the cloud."],
  ["langfuse-docs", "Langfuse Docs", "developer", "langfuse.com", "/api/mcp", "instant", "LF", "#18181b", ICON_BOOK,
    "Search official Langfuse LLM observability docs and SDK guides."],
  ["launchdarkly", "LaunchDarkly", "observability", "mcp.launchdarkly.com", "/mcp", "oauth", "LD", "#2563eb", ICON_FLAG,
    "Inspect and manage feature flags, targeting rules, and environments."],
  ["leadfeeder", "Leadfeeder", "comms", "mcp.leadfeeder.com", "/mcp", "oauth", "LF", "#0d9488", ICON_USERS,
    "Identify visiting companies, website engagement, and B2B leads."],
  ["lemlist", "lemlist", "comms", "app.lemlist.com", "/mcp", "oauth", "LM", "#2563eb", ICON_MAIL,
    "Manage multichannel outreach campaigns, sequences, and lead stats."],
  ["logrocket", "LogRocket", "observability", "mcp.logrocket.com", "/mcp", "oauth", "LR", "#764abc", ICON_ACTIVITY,
    "Inspect frontend session replays, JS errors, and performance issues."],
  ["lovable", "Lovable", "developer", "mcp.lovable.dev", "/", "oauth", "LV", "#e11d48", ICON_SPARKLES,
    "Interact with Lovable web app projects and generated codebases."],
  ["lucid", "Lucid", "productivity", "mcp.lucid.app", "/mcp", "oauth", "LC", "#e65c19", ICON_LAYERS,
    "Search and inspect Lucidchart diagrams and Lucidspark boards."],
  ["make", "Make", "productivity", "mcp.make.com", "/mcp", "oauth", "MK", "#6d00cc", ICON_ZAP,
    "Trigger and manage Make automation scenarios across connected apps."],
  ["manifold-markets", "Manifold Markets", "finance", "api.manifold.markets", "/v0/mcp", "instant", "MM", "#4338ca", ICON_TREND,
    "Search prediction markets, probabilities, and live odds."],
  ["mapbox", "Mapbox", "developer", "mcp.mapbox.com", "/mcp", "oauth", "MB", "#1f2937", ICON_MAP,
    "Run geocoding, POI search, directions, and isochrone queries."],
  ["mapbox-devkit", "Mapbox DevKit", "developer", "mcp-devkit.mapbox.com", "/mcp", "oauth", "MD", "#2563eb", ICON_MAP,
    "Manage Mapbox styles, tokens, tilesets, and developer workflows."],
  ["mapbox-docs", "Mapbox Docs", "developer", "mcp-docs.mapbox.com", "/mcp", "instant", "MX", "#1d4ed8", ICON_BOOK,
    "Search Mapbox SDK documentation, API references, and style specs."],
  ["mercado-pago", "Mercado Pago", "finance", "mcp.mercadopago.com", "/mcp", "oauth", "MP", "#009ee3", ICON_CARD,
    "Manage payments, preferences, refunds, and Mercado Pago SDK docs."],
  ["mercury", "Mercury", "finance", "mcp.mercury.com", "/mcp", "oauth", "MC", "#334155", ICON_CARD,
    "Inspect business bank accounts, balances, cards, and transactions."],
  ["microsoft-enterprise", "Microsoft Enterprise", "cloud", "mcp.svc.cloud.microsoft", "/enterprise", "oauth", "ME", "#0078d4", ICON_USERS,
    "Query Microsoft Entra directory users, groups, and enterprise data."],
  ["microsoft-learn", "Microsoft Learn", "developer", "learn.microsoft.com", "/api/mcp", "instant", "ML", "#0067b8", ICON_BOOK,
    "Search official Microsoft, Azure, and .NET technical documentation."],
  ["microsoft-sentinel", "Microsoft Sentinel", "security", "sentinel.microsoft.com", "/mcp/data-exploration", "oauth", "MS", "#005ba1", ICON_SHIELD,
    "Explore SIEM security tables, threats, and incident telemetry."],
  ["mintlify", "Mintlify", "developer", "mcp.mintlify.com", "/", "oauth", "MN", "#0d9488", ICON_BOOK,
    "Manage Mintlify documentation sites, deployments, and updates."],
  ["mintlify-docs", "Mintlify Docs", "developer", "www.mintlify.com", "/docs/mcp", "instant", "MD", "#0f766e", ICON_BOOK,
    "Search official Mintlify documentation, components, and MDX guides."],
  ["miro", "Miro", "productivity", "mcp.miro.com", "/", "oauth", "MR", "#c28e00", ICON_LAYERS,
    "Read and create Miro boards, diagrams, sticky notes, and docs."],
  ["mixpanel", "Mixpanel", "ai-data", "mcp.mixpanel.com", "/mcp", "oauth", "MP", "#7856ff", ICON_CHART,
    "Query events, retention, funnels, and user analytics in Mixpanel."],
  ["mobbin", "Mobbin", "design", "api.mobbin.com", "/mcp", "oauth", "MB", "#18181b", ICON_IMAGE,
    "Search real-world mobile and web UI design patterns and flows."],
  ["modal", "Modal", "ai-data", "mcp.modal.com", "/mcp", "oauth", "MD", "#15803d", ICON_SERVER,
    "Inspect and operate serverless GPU functions, apps, and sandboxes."],
  ["monday", "monday.com", "productivity", "mcp.monday.com", "/mcp", "oauth", "MN", "#e11d48", ICON_CHECK,
    "Read and update boards, items, columns, and work workflows."],
  ["morningstar", "Morningstar", "finance", "mcp.morningstar.com", "/mcp", "oauth", "MS", "#c8102e", ICON_TREND,
    "Access investment research, fund ratings, and financial metrics."],
  ["motherduck", "MotherDuck", "ai-data", "api.motherduck.com", "/mcp", "oauth", "MD", "#ca8a04", ICON_DB,
    "Explore cloud DuckDB databases and run fast analytical SQL queries."],
  ["mural", "Mural", "productivity", "mcp-canvas.mural.co", "/mcp", "oauth", "MU", "#e11d48", ICON_LAYERS,
    "Read and collaborate on Mural visual workspaces and canvases."],
  ["mux", "Mux", "design", "mcp.mux.com", "/", "oauth", "MX", "#e11d48", ICON_VIDEO,
    "Manage Mux video assets, live streams, playback IDs, and metrics."],
  ["netdata", "Netdata", "observability", "app.netdata.cloud", "/api/v1/mcp", "bearer", "ND", "#00ab44", ICON_ACTIVITY,
    "Query real-time host metrics, logs, alerts, and anomaly detection."],
  ["netlify", "Netlify", "cloud", "netlify-mcp.netlify.app", "/mcp", "oauth", "NL", "#00857c", ICON_CLOUD,
    "Deploy sites, manage environment variables, DNS, and build logs."],
  ["new-relic", "New Relic", "observability", "mcp.newrelic.com", "/mcp", "oauth", "NR", "#0f8a5f", ICON_ACTIVITY,
    "Run NRQL queries, inspect entities, APM traces, and alert policies."],
  ["ngrok", "ngrok", "cloud", "mcp.ngrok.com", "/mcp", "oauth", "NG", "#1f1e37", ICON_GLOBE,
    "Manage ngrok endpoints, traffic policies, domains, and tunnels."],
  ["nimble", "Nimble", "ai-data", "mcp.nimbleway.com", "/mcp", "oauth", "NM", "#4f46e5", ICON_SEARCH,
    "Extract live structured web, SERP, and e-commerce data."],
  ["openai-docs", "OpenAI Docs", "developer", "developers.openai.com", "/mcp", "instant", "OA", "#111827", ICON_BOOK,
    "Search official OpenAI API documentation, guides, and references."],
  ["openzeppelin-solidity", "OpenZeppelin Solidity", "developer", "mcp.openzeppelin.com", "/contracts/solidity/mcp", "instant", "OZ", "#4e5ee4", ICON_CODE,
    "Generate audited ERC-20, ERC-721, and Solidity smart contracts."],
  ["otter", "Otter.ai", "productivity", "mcp.otter.ai", "/mcp", "oauth", "OT", "#1264a3", ICON_MIC,
    "Search voice transcripts, meeting summaries, and speaker notes."],
  ["paddle", "Paddle", "finance", "mcp.paddle.com", "/mcp", "oauth", "PD", "#1f2937", ICON_CARD,
    "Manage Paddle billing products, prices, subscriptions, and invoices."],
  ["pagerduty", "PagerDuty", "observability", "mcp.pagerduty.com", "/mcp", "oauth", "PD", "#06ac38", ICON_ALERT,
    "Inspect incidents, on-call schedules, escalation policies, and services."],
  ["pandadoc", "PandaDoc", "productivity", "mcp.pandadoc.com", "/v1/mcp", "oauth", "PD", "#248567", ICON_FILE,
    "Create, search, and track e-signature documents and templates."],
  ["parallel-search", "Parallel Search", "ai-data", "search-mcp.parallel.ai", "/mcp", "oauth", "PS", "#18181b", ICON_SEARCH,
    "Run high-precision agentic web search with grounded excerpts."],
  ["parallel-task", "Parallel Task", "ai-data", "task-mcp.parallel.ai", "/mcp", "oauth", "PT", "#334155", ICON_SPARKLES,
    "Run deep multi-source web research and structured data enrichment."],
  ["paypal", "PayPal", "finance", "mcp.paypal.com", "/mcp", "oauth", "PP", "#003087", ICON_CARD,
    "Manage PayPal invoices, orders, payments, disputes, and subscriptions."],
  ["plaid", "Plaid", "finance", "api.dashboard.plaid.com", "/mcp/mcp", "oauth", "PL", "#111111", ICON_CARD,
    "Diagnose Plaid Link integrations, webhooks, API logs, and status."],
  ["plain", "Plain", "comms", "mcp.plain.com", "/mcp", "oauth", "PL", "#18181b", ICON_MESSAGE,
    "Search and manage B2B customer support threads and SLAs."],
  ["planetscale", "PlanetScale", "cloud", "mcp.pscale.dev", "/mcp/planetscale", "oauth", "PS", "#18181b", ICON_DB,
    "Inspect databases, branches, schemas, deploy requests, and insights."],
  ["polar-signals", "Polar Signals", "observability", "api.polarsignals.com", "/api/mcp/", "oauth", "PS", "#2563eb", ICON_ACTIVITY,
    "Query continuous CPU and memory profiles to find hotspots."],
  ["port-io", "Port.io", "developer", "mcp.port.io", "/v1", "oauth", "PT", "#18181b", ICON_LAYERS,
    "Query internal developer portal entities, scorecards, and actions."],
  ["postman", "Postman", "developer", "mcp.postman.com", "/mcp", "oauth", "PM", "#e5531a", ICON_CODE,
    "Access Postman workspaces, collections, environments, and API specs."],
  ["preset", "Preset", "ai-data", "mcp.app.preset.io", "/mcp", "oauth", "PR", "#0d9488", ICON_CHART,
    "Explore Apache Superset dashboards, charts, datasets, and SQL."],
  ["prisma", "Prisma", "cloud", "mcp.prisma.io", "/mcp", "oauth", "PR", "#2d3748", ICON_DB,
    "Provision and manage Prisma Postgres databases and backups."],
  ["qt-docs", "Qt Docs", "developer", "qt-docs-mcp.qt.io", "/mcp", "instant", "QT", "#2e8b57", ICON_BOOK,
    "Search official Qt C++ and QML framework documentation."],
  ["railway", "Railway", "cloud", "mcp.railway.com", "/", "oauth", "RW", "#18181b", ICON_SERVER,
    "Deploy services, inspect build logs, variables, and environments."],
  ["ramp", "Ramp", "finance", "ramp-mcp-remote.ramp.com", "/mcp", "oauth", "RM", "#18181b", ICON_CARD,
    "Analyze corporate spend, transactions, bills, vendors, and budgets."],
  ["raygun", "Raygun", "observability", "api.raygun.com", "/v3/mcp", "oauth", "RG", "#0ea5e9", ICON_ALERT,
    "Investigate crash reports, deployments, and real-user performance."],
  ["read-ai", "Read AI", "productivity", "api.read.ai", "/mcp", "oauth", "RA", "#4f46e5", ICON_MIC,
    "Search meeting transcripts, summaries, topics, and follow-ups."],
  ["render", "Render", "cloud", "mcp.render.com", "/mcp", "oauth", "RN", "#18181b", ICON_CLOUD,
    "Manage Render web services, Postgres databases, logs, and deploys."],
  ["replicate", "Replicate", "ai-data", "mcp.replicate.com", "/mcp", "oauth", "RP", "#18181b", ICON_SPARKLES,
    "Search open-source AI models, run predictions, and inspect outputs."],
  ["resend", "Resend", "comms", "mcp.resend.com", "/mcp", "oauth", "RS", "#111111", ICON_MAIL,
    "Send transactional emails and manage audiences, domains, and broadcasts."],
  ["revenuecat", "RevenueCat", "developer", "mcp.revenuecat.ai", "/mcp", "oauth", "RC", "#e11d48", ICON_CARD,
    "Manage mobile subscriptions, offerings, entitlements, and analytics."],
  ["rootly", "Rootly", "observability", "mcp.rootly.com", "/mcp", "oauth", "RT", "#6d28d9", ICON_ALERT,
    "Manage incidents, retrospectives, action items, and on-call rotations."],
  ["rudderstack", "RudderStack", "ai-data", "mcp.rudderstack.com", "/mcp", "oauth", "RS", "#1d4ed8", ICON_LAYERS,
    "Inspect customer data pipelines, tracking plans, and event schemas."],
  ["runway", "Runway", "design", "mcp.runwayml.com", "/mcp", "oauth", "RW", "#18181b", ICON_VIDEO,
    "Generate and edit AI video and visual assets with Runway models."],
  ["sanity", "Sanity", "developer", "mcp.sanity.io", "/", "oauth", "SN", "#f03e2f", ICON_FILE,
    "Query GROQ datasets, inspect schemas, and edit structured CMS content."],
  ["semgrep", "Semgrep", "security", "mcp.semgrep.ai", "/mcp", "oauth", "SG", "#1d9a6c", ICON_SHIELD,
    "Scan code for security vulnerabilities, SAST findings, and secrets."],
  ["serpapi", "SerpApi", "ai-data", "mcp.serpapi.com", "/mcp", "bearer", "SA", "#1d4ed8", ICON_SEARCH,
    "Fetch live structured search results from Google, Bing, and more."],
  ["shippo", "Shippo", "finance", "mcp.shippo.com", "/", "oauth", "SP", "#16a34a", ICON_BOX,
    "Compare carrier shipping rates, create labels, and track parcels."],
  ["shortcut", "Shortcut", "productivity", "mcp.shortcut.com", "/mcp", "oauth", "SC", "#4f46e5", ICON_CHECK,
    "Search, create, and update Shortcut stories, epics, and iterations."],
  ["skyvern", "Skyvern", "ai-data", "api.skyvern.com", "/mcp/", "oauth", "SV", "#2563eb", ICON_GLOBE,
    "Automate multi-step browser workflows, forms, and web extraction."],
  ["sonatype", "Sonatype", "security", "mcp.guide.sonatype.com", "/mcp", "bearer", "SN", "#6b21a8", ICON_SHIELD,
    "Check open-source dependency versions, CVEs, and Trust Scores."],
  ["speakeasy", "Speakeasy", "developer", "ai.speakeasy.com", "/platform-mcp", "oauth", "SE", "#18181b", ICON_CODE,
    "Generate typed SDKs, validate OpenAPI specs, and manage API pipelines."],
  ["spline", "Spline", "design", "mcp.spline.design", "/mcp", "oauth", "SP", "#2563eb", ICON_BOX,
    "Inspect and build interactive 3D scenes and assets in Spline."],
  ["spotify-confidence", "Spotify Confidence", "observability", "mcp.confidence.dev", "/mcp/flags", "oauth", "SC", "#15803d", ICON_FLAG,
    "Manage feature flags, rollouts, and A/B experiments in Confidence."],
  ["square", "Square", "finance", "mcp.squareup.com", "/mcp", "oauth", "SQ", "#18181b", ICON_CARD,
    "Query Square payments, catalog items, orders, and merchant data."],
  ["stack-overflow", "Stack Overflow", "developer", "mcp.stackoverflow.com", "/", "bearer", "SO", "#e06c18", ICON_BOOK,
    "Search verified Stack Overflow questions, answers, and team knowledge."],
  ["statsig", "Statsig", "observability", "api.statsig.com", "/v1/mcp", "oauth", "ST", "#194b7d", ICON_FLAG,
    "Manage feature gates, dynamic configs, experiments, and metrics."],
  ["stytch", "Stytch", "security", "mcp.stytch.dev", "/mcp", "oauth", "SY", "#19303d", ICON_KEY,
    "Manage Stytch auth projects, users, sessions, and B2B organizations."],
  ["svelte", "Svelte", "developer", "mcp.svelte.dev", "/mcp", "instant", "SV", "#e03e00", ICON_CODE,
    "Search official Svelte 5 and SvelteKit documentation and autofixers."],
  ["swagger", "Swagger", "developer", "swagger.mcp.smartbear.com", "/mcp", "oauth", "SW", "#4b8b29", ICON_CODE,
    "Access SwaggerHub OpenAPI definitions, versions, and API standards."],
  ["tavily", "Tavily", "ai-data", "mcp.tavily.com", "/mcp/", "oauth", "TV", "#1d4ed8", ICON_SEARCH,
    "Run real-time AI web search, page extraction, and site mapping."],
  ["telnyx", "Telnyx", "comms", "api.telnyx.com", "/v2/mcp", "oauth", "TX", "#008a5e", ICON_PHONE,
    "Operate voice, SMS, messaging, and telephony APIs on Telnyx."],
  ["temporal-docs", "Temporal Docs", "developer", "temporal.mcp.kapa.ai", "/", "oauth", "TP", "#18181b", ICON_BOOK,
    "Search Temporal durable execution docs, SDKs, and architecture guides."],
  ["thoughtspot", "ThoughtSpot", "ai-data", "agent.thoughtspot.app", "/mcp", "oauth", "TS", "#2563eb", ICON_CHART,
    "Ask natural-language BI questions over governed ThoughtSpot models."],
  ["tldv", "tl;dv", "productivity", "mcp.tldv.io", "/mcp", "oauth", "TL", "#4f46e5", ICON_VIDEO,
    "Search recorded Zoom, Meet, and Teams transcripts and highlights."],
  ["todoist", "Todoist", "productivity", "ai.todoist.net", "/mcp", "oauth", "TD", "#dc4c3e", ICON_CHECK,
    "Create, search, complete, and organize Todoist tasks and projects."],
  ["twelve-data", "Twelve Data", "finance", "mcp.twelvedata.com", "/mcp", "oauth", "12", "#1d4ed8", ICON_TREND,
    "Query live stocks, ETFs, forex, crypto, and technical indicators."],
  ["twilio", "Twilio", "comms", "mcp.twilio.com", "/mcp", "oauth", "TW", "#d62439", ICON_PHONE,
    "Manage Twilio accounts, SMS messaging, voice calls, and phone numbers."],
  ["typeform", "Typeform", "productivity", "api.typeform.com", "/mcp", "oauth", "TF", "#262627", ICON_FILE,
    "Inspect forms, create surveys, and analyze Typeform responses."],
  ["unblocked", "Unblocked", "developer", "getunblocked.com", "/api/mcpsse", "oauth", "UB", "#18181b", ICON_CODE,
    "Query unified engineering context across code, PRs, Slack, and docs."],
  ["upstash", "Upstash", "cloud", "mcp.upstash.com", "/mcp", "oauth", "UP", "#008a5e", ICON_DB,
    "Manage serverless Redis databases, Vector indexes, and QStash queues."],
  ["val-town", "Val Town", "cloud", "api.val.town", "/v3/mcp", "oauth", "VT", "#2563eb", ICON_CODE,
    "Create, edit, and run serverless TypeScript vals and HTTP endpoints."],
  ["vanta", "Vanta", "security", "mcp.vanta.com", "/mcp", "oauth", "VN", "#5b21b6", ICON_SHIELD,
    "Inspect compliance tests, security frameworks, vulnerabilities, and controls."],
  ["virustotal", "VirusTotal", "security", "ai.virustotal.com", "/mcp", "oauth", "VT", "#2563eb", ICON_SHIELD,
    "Analyze suspicious URLs, domains, IP addresses, and file hashes."],
  ["wandb", "Weights & Biases", "ai-data", "mcp.withwandb.com", "/mcp", "bearer", "WB", "#b45309", ICON_CHART,
    "Query ML experiment runs, Weave traces, evaluations, and artifacts."],
  ["webflow", "Webflow", "design", "mcp.webflow.com", "/mcp", "oauth", "WF", "#146ef5", ICON_PALETTE,
    "Manage Webflow sites, CMS collections, pages, and site publishing."],
  ["whimsical", "Whimsical", "productivity", "mcp.whimsical.com", "/mcp", "oauth", "WH", "#7c3aed", ICON_LAYERS,
    "Create and inspect flowcharts, mind maps, and wireframes."],
  ["wix", "Wix", "design", "mcp.wix.com", "/mcp", "oauth", "WX", "#18181b", ICON_GLOBE,
    "Manage Wix websites, CMS data, apps, and site configurations."],
  ["wolfram", "Wolfram", "ai-data", "agenttools.wolfram.com", "/mcp", "instant", "WF", "#d9381e", ICON_SPARKLES,
    "Run symbolic math, computation, and curated Wolfram|Alpha queries."],
  ["workos", "WorkOS", "security", "mcp.workos.com", "/mcp", "oauth", "WO", "#5b5bd6", ICON_KEY,
    "Manage enterprise SSO, Directory Sync, organizations, and AuthKit."],
  ["xero", "Xero", "finance", "mcp.xero.com", "/mcp", "oauth", "XR", "#0f8ec7", ICON_CARD,
    "Query invoices, contacts, accounts, and bookkeeping reports in Xero."],
  ["you-com", "You.com", "ai-data", "api.you.com", "/mcp", "oauth", "YO", "#2563eb", ICON_SEARCH,
    "Run live web search and grounded research queries via You.com."],
  ["zapier", "Zapier", "productivity", "mcp.zapier.com", "/api/v1/connect", "oauth", "ZP", "#ea580c", ICON_ZAP,
    "Execute Zapier actions across thousands of connected SaaS apps."],
  ["zenable", "Zenable", "security", "mcp.zenable.app", "/", "oauth", "ZN", "#0f766e", ICON_SHIELD,
    "Enforce deterministic code guardrails and security policy checks."],
  ["zendesk", "Zendesk", "comms", "mcp.zendesk.com", "/mcp", "oauth", "ZD", "#03363d", ICON_MESSAGE,
    "Search support tickets, customers, macros, and help center articles."],
  ["zoom", "Zoom", "productivity", "mcp.zoom.us", "/mcp/zoom/streamable", "oauth", "ZM", "#0b5cff", ICON_VIDEO,
    "Manage Zoom meetings, recordings, team chat, docs, and tasks."],
  ["zoominfo", "ZoomInfo", "comms", "mcp.zoominfo.com", "/mcp", "oauth", "ZI", "#dc2626", ICON_USERS,
    "Enrich B2B accounts, contacts, org charts, and buyer intent signals."],
];

export const CURATED_MCP_APPS: readonly CuratedAppEntry[] = [
  ...FEATURED_ENTRIES.map(toEntry),
  ...DIRECTORY_ENTRIES.map(toEntry),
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
  readonly auth: AppAuthMode;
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
