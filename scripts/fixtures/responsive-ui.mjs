// Deliberately fake data. This fixture never reads credentials, cookies, or a live API.
export const longName = `fixture-${"long-project-name-".repeat(7)}`;
const at = "2026-01-01T12:00:00.000Z";
export const commit = "a".repeat(40);
export const historicalCommit = "c".repeat(40);
const commits = [commit, historicalCommit].map((oid, index) => ({ oid, shortOid: oid.slice(0, 7),
  message: index ? "Historical fixture content" : "Latest fixture content", author: "Fixture author", timestamp: 1767268800000 - index * 86400000 }));
const file = { path: "fixture/SKILL.md", size: 120, isBinary: false };
const supportFile = { path: "fixture/notes.md", size: 100, isBinary: false };
const server = {
  name: longName, url: "https://fixture.invalid/mcp", kind: "mcp", hasHeaders: false,
  updatedAt: at, status: "ready", toolsCount: 12,
};
const catalogItem = {
  id: "fixture", name: longName, title: longName, category: "developer", host: "fixture.invalid",
  path: "/mcp", auth: "instant", badge: "F", color: "#188c7b", logoUrl: "/favicon.svg",
  description: "A local-only fixture with long names, metadata, and connected tool summaries.",
  url: server.url, normalizedUrl: server.url,
};
const session = {
  deviceId: "fixture-device", deviceName: longName, kind: "agent", createdAt: at,
  expiresAt: "2030-01-01T00:00:00.000Z", lastSeenAt: at,
  allowedServers: [longName], allowedSkills: [longName], allowedWorkspaces: [longName],
  location: longName, ip: "192.0.2.1", userAgent: "Fixture browser",
};
const audit = {
  id: "fixture-call", deviceId: session.deviceId, deviceName: longName, sessionKind: "agent",
  server: longName, tool: longName, at, durationMs: 1234, isError: false,
  agentName: longName, location: longName, ip: "192.0.2.1",
};
export const googleTargets = ["gmail", "google-drive", "google-calendar", "google-docs", "google-sheets",
  "google-people", "google-tasks", "youtube", "gmail-send", "google-drive-write", "google-calendar-write",
  "google-docs-write", "google-sheets-write", "google-people-write", "google-tasks-write"].map((serverName, index) => ({
    id: `connector:${serverName}`, serverName, label: `${serverName} · ${longName}`,
    kind: "connector", templateId: serverName, access: index < 8 ? "read" : "write",
    status: index < 2 ? "connected" : index < 4 ? "needs_sign_in" : "not_connected",
    connected: index < 2, pending: false, connectable: true, matchSource: "provider", logoUrl: "/favicon.svg",
  }));
export const app = {
  id: "fixture-app", provider: "google", name: longName, clientId: `public-fixture-${longName}`,
  hasClientSecret: false, authorizationEndpoint: "https://fixture.invalid/authorize",
  tokenEndpoint: "https://fixture.invalid/exchange", createdAt: at, updatedAt: at,
  usage: { connectors: googleTargets.map((target) => target.serverName), servers: [] }, connections: googleTargets,
};
const skill = {
  id: "fixture", name: longName, description: "Offline fixture skill for responsive layout checks.",
  entryPath: file.path, dir: "fixture", tags: [longName], files: [file, supportFile],
};
const workspace = {
  name: longName, repo: "fixture-repo", remote: "https://fixture.invalid/repo.git", createdAt: at,
  fileCount: 24, lastCommit: { oid: commit, message: longName, timestamp: 1767268800 },
};
const counts = Object.fromEntries(["all", "cloud", "observability", "developer", "ai-data",
  "productivity", "design", "comms", "finance", "security"].map((key) => [key, key === "all" || key === "developer" ? 1 : 0]));

export function fixtureResponse(url, method = "GET") {
  const path = url.pathname;
  if (path === "/api/me") return {
    authenticated: true, username: longName, deviceId: "fixture-browser", email: "fixture@example.invalid",
    createdAt: at, accountUrl: "https://fixture.invalid/account", mcpUrl: "https://fixture.invalid/mcp",
  };
  if (path === "/api/servers") return { servers: [
    { ...server, curated: catalogItem }, { ...server, name: `${longName}-alias`, curated: catalogItem },
    { ...server, name: "fixture-custom", url: "https://fixture.invalid/custom" },
  ], lastSync: null };
  if (path === "/api/catalog") return { version: "fixture", items: [catalogItem], total: 1,
    offset: 0, limit: 24, hasMore: false, counts };
  if (path === "/api/connectors/templates") return { templates: [], callbackUrl: "https://fixture.invalid/callback" };
  if (path === "/api/oauth-apps") return { apps: [app] };
  if (path === "/api/oauth-apps/fixture-app/connect" && method === "POST") return {
    status: "already_connected", appId: app.id, appName: "Fixture OAuth app",
  };
  if (path === "/api/oauth-apps/providers") return {
    providers: [{ key: "google", label: "Google", authorizationEndpoint: app.authorizationEndpoint,
      tokenEndpoint: app.tokenEndpoint, tokenAuth: "client_secret_post", envConfigured: false }],
    redirectUris: { connector: "https://fixture.invalid/callback", mcp: "https://fixture.invalid/mcp/callback" },
  };
  if (path === "/api/oauth-apps/fixture-app/connections") return { appId: app.id, appName: app.name,
    provider: app.provider, connections: googleTargets };
  if (path === "/api/sessions") return { sessions: [session] };
  if (path === "/api/audit") return { calls: [audit] };
  if (path === "/api/audit/fixture-call") return { call: audit };
  if (path === "/api/skills") return { repo: "fixture", commit, skills: [skill], files: [file, supportFile], commits };
  if (path === "/api/skills/file") return { path: url.searchParams.get("path") ?? file.path, size: 120, isBinary: false,
    content: url.searchParams.has("at") ? "# Historical fixture\n\nRead-only historical content.\n" :
      "---\nname: fixture\ndescription: Offline responsive fixture\n---\n\n# Fixture\n\nNo live data.\n", commit };
  if (path === "/api/skills/history") return { path: url.searchParams.get("path") ?? file.path, commit, commits };
  if (path === "/api/workspaces") return { workspaces: [workspace] };
  if (/^\/api\/workspaces\/[^/]+\/tree$/.test(path)) return {
    workspace: longName, repo: "fixture", branch: "main", branches: ["main", "fixture-branch"], commit,
    files: [{ path: "README.md", size: 100, isBinary: false }], commits,
  };
  if (/^\/api\/workspaces\/[^/]+\/file$/.test(path)) return { path: url.searchParams.get("path") ?? "README.md",
    size: 100, isBinary: false, content: "# Workspace fixture\n\nOffline local-only file.\n", commit };
  if (/^\/api\/workspaces\/[^/]+\/export$/.test(path) && method === "POST") return {
    workspace: longName, repo: "fixture", remote: "https://fixture.invalid/repo.git", token: "fixture-not-a-credential",
    expiresAt: "2030-01-01T00:00:00.000Z", access: "read", cloneUrl: "https://fixture.invalid/repo.git",
    cloneCommand: "git clone https://fixture.invalid/repo.git",
  };
  if (/^\/api\/servers\/[^/]+\/events$/.test(path)) return {
    server: decodeURIComponent(path.split("/")[3]), serverStatus: "ready", ready: true, kind: "mcp", mode: "unconfigured",
    upstreamSubscriptions: [], webhooks: [], eventSubscriptions: [], recentEvents: [],
    webhookHint: { signatureHeader: "fixture-signature", signatureFormat: "fixture" },
    mcpSubscribe: { mcpUrl: "https://fixture.invalid/mcp", eventName: "upstream.event", arguments: { server: "fixture" },
      pollRequest: { jsonrpc: "2.0", id: 1, method: "events/poll", params: { cursor: 0, limit: 100 } },
      cliWatchCommand: "mcpfs events watch fixture" },
  };
  if (/^\/api\/(github|gitlab)\/(status|repos)$/.test(path)) return {
    configured: false, connected: false, repos: [],
  };
  if (path === "/api/events/sources") return { sources: [] };
  if (path === "/api/webhooks") return { webhooks: [] };
  if (path === "/api/events/upstream") return { subscriptions: [] };
  if (path === "/api/events/subscriptions") return { subscriptions: [] };
  if (/^\/api\/servers\/[^/]+\/tools$/.test(path)) return { server: longName, total: 1,
    tools: [{ name: longName, description: longName }] };
  return undefined;
}

export const sharedDetailFixture = `
<section class="page-container detail-page" aria-label="Shared detail fixture">
  <a class="detail-back" href="/mcp_servers">← MCP Servers</a>
  <header class="page-head detail-header">
    <div><h1 class="page-title">${longName}</h1><p class="page-sub">A shared detail layout with very long content.</p></div>
    <div class="page-head-actions"><button class="btn-secondary">Reconnect this fixture account</button><button class="btn-primary">Refresh all fixture tools</button></div>
  </header>
  <section class="detail-section list-surface entity-list">
    <a class="entity-summary" href="/oauth_apps/fixture-app"><div><strong>${longName}</strong><div class="entity-counts"><span class="status-pill status-ok">12 connected</span><span class="scope-pill">${longName}</span></div></div><span aria-hidden="true">→</span></a>
    <a class="entity-summary" href="/activity/fixture-call"><div><strong>Activity details</strong><p class="page-sub">${longName}</p></div><span aria-hidden="true">→</span></a>
  </section>
</section>`;
