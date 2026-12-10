/**
 * /llms.txt (text version of mcpfs.leostera.dev with full product info) and /setup.md
 * (step-by-step setup instructions read by coding agents via "Onboard your agent").
 */
import siteConfig from './site.config.json' with { type: 'json' };

export const ORIGIN = siteConfig.origin;

export const APP_ORIGIN = siteConfig.appOrigin;

export const SETUP_GUIDE_URL = `${APP_ORIGIN}/setup.md`;

export const REPO_URL = siteConfig.repoUrl;

export const NPM_PACKAGE = siteConfig.npmPackage;

export const NPM_URL = siteConfig.npmUrl;

export const AUTHOR_URL = siteConfig.authorUrl;

export const ORG_URL = siteConfig.orgUrl;

export const onboardPrompt = `Fetch and follow the instructions at ${SETUP_GUIDE_URL} to set up mcpfs.`;

/** /llms.txt: complete plain-text version of the website for LLMs and crawlers. */
export const llmsTxt = `# mcpfs

> self-hostable mcpfs for all your agents

Use mcpfs to give your agents mcpfs tools, skills, and workspaces versioned and synced across
machines, and all your secrets safe on the cloud.

## Links

- Website: ${ORIGIN}
- Setup guide for agents: ${SETUP_GUIDE_URL}
- Install script: ${ORIGIN}/install.sh
- GitHub: ${REPO_URL}
- npm: ${NPM_URL}

## Quickstart

Install \`mcpfs\` globally so it stays on \`$PATH\`, then run setup:

\`\`\`sh
npm install -g mcpfs-cli && mcpfs setup
# or: cargo install mcpfs && mcpfs setup
\`\`\`

Sign in with your email (1-click link or 6-digit code), auto-install the bundled agent skill
(\`mcpfs skill --install\`), mount \`/Users/Shared/mcpfs/\`, auto-detect existing \`mcp.json\` / MCP client
configs (Claude Code, Claude Desktop, Cursor, Codex, VS Code, Windsurf, Pi, OpenCode) to pick which
remote servers to re-auth and migrate (or run \`mcpfs migrate\` anytime), and open
\`https://<username>.mcpfs.xyz/mcp_servers\` to connect any of 409+ live-verified remote MCP servers
(searchable by category, with multi-account connections) or OAuth 2.0 & API-key REST connectors
(Gmail, Google Calendar, Drive, Spotify, Strava, GitHub REST, Discord, Slack, Hetzner, Wise, or any
custom REST API) — or run \`mcpfs add <name> <url>\`.

Execute typed modules from \`/Users/Shared/mcpfs/servers/\` using \`codemode\`:

\`\`\`ts
import linear from "/Users/Shared/mcpfs/servers/linear/index.ts";

const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);
return open;
\`\`\`

## Cloud Code Mode (\`run_code\`) on \`POST /mcp\`

Hosted and mobile agents (Cloudflare Managed Agents, Claude Managed Agents, Grokbot, Claude
Desktop/iOS, ChatGPT) connect one personal MCP URL over OAuth 2.1:

- URL: \`https://<username>.mcpfs.xyz/mcp\`
- Tools: \`search_tools\`, \`describe_tool\`, \`call_tool\`, **\`run_code\`** (executes multi-tool JS
  scripts via \`mcpfs.<server>.<tool>(args)\` in an isolated zero-egress cloud sandbox with full
  \`act_…\` audit logging), \`list_mcp_servers\`, \`add_mcp_server\`, \`remove_mcp_server\`,
  \`sync_mcp_servers\`, \`list_workspaces\`, \`create_workspace\`, and \`audit_log\`.

## Web dashboard (\`https://<username>.mcpfs.xyz\`)

- \`/mcp_servers\` — 409+ live-verified MCP servers (paginated + instant search + categories + multi-account) plus OAuth 2.0 & API-key REST connectors (typed tools + \`request\` escape hatch with strict host allowlisting)
- \`/agents\` & \`/agents/new\` — launch and manage Cloudflare, Claude, and OpenAI / Codex cloud agents via a 4-step wizard using scoped MCP sessions
- \`/skills\` — browse and edit shared \`SKILL.md\` guides and scripts synced across machines
- \`/workspaces\` & \`/w/<name>\` — scalable workspaces table (name, last commit, file count) and full-bleed embedded Monaco code IDE (nested folder tree, multi-tab editing, \`⌘P\` Quick Open, \`⌘S\` secret-scanned save, Markdown preview, commit history)
- \`/access\` — configure per-device, OAuth client, and agent access to servers, skills, and workspaces, or revoke access in one click
- \`/activity\` & \`/activity/act_<base62>\` — searchable metadata-only call log (\`device:…\`, \`server:…\`, \`tool:…\`, \`status:error\`) with compact per-call detail views
- \`/settings\` — connect Cloudflare, Claude, and OpenAI / Codex once in **Settings → Providers** (encrypted in your account vault, never pasted per agent) and revoke other web sessions

## What lives in /Users/Shared/mcpfs/

One mounted folder on macOS — or plain \`git clone\` on Linux, CI, and sandboxes:

- \`/Users/Shared/mcpfs/servers/\` — read-only typed TypeScript modules generated from each connected MCP server and REST connector. Every upstream tool update lands as a Git diff you can review or pin by SHA.
- \`/Users/Shared/mcpfs/skills/\` — read-write folder where agents save reusable scripts and \`SKILL.md\` guides that sync across every machine and sandbox.
- \`/Users/Shared/mcpfs/workspace/<name>/\` — every folder you \`mkdir\` becomes its own isolated Git repository with independent history, also editable in the embedded Monaco IDE at \`/w/<name>\`.

## Your tools on disk, your secrets in the cloud

- **Encrypted in the cloud:** Upstream OAuth tokens, REST connector credentials, and AI provider keys stay encrypted in the cloud with automatic token refresh — never in local config files, env vars, or Git.
- **Zero-egress sandboxes & host allowlists:** Cloud Code Mode (\`run_code\`) runs with zero outbound internet access, REST connectors enforce strict host allowlists, and runtime redaction scrubs leaked secrets from tool responses and errors.
- **macOS Keychain & secret-scanned saves:** Your local device token lives in macOS Keychain, and edits in \`skills/\`, \`workspace/\`, and \`/w/<name>\` are scanned for leaked keys before saving or syncing.
- **Searchable \`/activity\` & live \`/access\` scoping:** Inspect \`act_…\` activity logs by device, server, tool, agent, or status on \`/activity\`, dynamically scope servers/skills/workspaces per session on \`/access\`, and revoke any session in one click.

## CLI commands

- \`npm install -g mcpfs-cli\` / \`cargo install mcpfs\` — install the \`mcpfs\` CLI globally on \`$PATH\`
- \`mcpfs setup\` — sign in by email, install the bundled skill, mount \`/Users/Shared/mcpfs/\`, auto-detect existing MCP configs to migrate, and open \`/mcp_servers\`
- \`mcpfs migrate\` — discover existing \`mcp.json\` / MCP configs (Claude Code, Claude Desktop, Cursor, Codex, VS Code, Windsurf, Pi, OpenCode) and migrate selected remote MCP servers into \`mcpfs\`
- \`mcpfs create-worker [dir]\` — scaffold a ready-to-deploy self-hosted deployment on your own domain
- \`mcpfs add <name> <url>\` — connect an MCP server (OAuth auto-open/poll, \`--header\`, \`op://\`, \`--cf-access\`)
- \`mcpfs rm <name>\` — disconnect an MCP server and delete its stored credentials
- \`mcpfs ls\` — list connected MCP servers and sync status
- \`mcpfs sync\` — unified cloud + local sync for tool schemas and your mounted folder
- \`mcpfs skill --install\` — print or install the bundled agent skill
- \`mcpfs status\` — show account URL, mount health, synced servers, and active workspaces
- \`mcpfs whoami\` — show the currently signed-in account
- \`mcpfs workspace <ls|create|rm>\` — list, create, or remove isolated workspaces
- \`mcpfs daemon start|stop|restart|status|logs\` (or \`mcpfs start|stop|restart\`) — manage the background mount service
- \`mcpfs logout\` — unmount and sign out
`;

/** /setup.md: step-by-step onboarding instructions for coding agents. */
export const setupMd = `# Set up mcpfs

Follow these steps with the user to install \`mcpfs\`, sign in, mount \`/Users/Shared/mcpfs/\`, and connect
their MCP servers and REST connectors.

## 1. Install \`mcpfs\` globally

Install \`mcpfs\` globally first so the \`mcpfs\` binary stays permanently on \`$PATH\` (avoid relying
on ephemeral \`npx\`):

\`\`\`sh
npm install -g mcpfs-cli
# or: npm install -g @mcpfs/cli
\`\`\`

Or install the native binary from crates.io or the standalone shell installer (macOS arm64/x64,
Linux x64/arm64):

\`\`\`sh
cargo install mcpfs
\`\`\`

\`\`\`sh
curl -fsSL ${ORIGIN}/install.sh | sh
\`\`\`

## 2. Ask the user for their email + username, then run non-interactive setup

1. Ask the user for:
   - Their **email address**
   - Their **desired username** (used for \`https://<username>.mcpfs.xyz\`; ignored automatically if the email already has an account)
2. Tell the user you are sending them a sign-in email and ask them to **click the sign-in link in the email** (do **not** ask them to paste a code — clicking the link automatically continues setup).
3. Immediately run non-interactive setup (with a generous timeout, e.g. 5 minutes, or in the background so the user sees your message and can click the link):

\`\`\`sh
mcpfs setup --email <email> --username <username>
\`\`\`

   When the user clicks the 1-click link in their email, setup automatically completes sign-in, claims their username (if new), installs the bundled agent skill (\`mcpfs skill --install\`), mounts \`/Users/Shared/mcpfs/\`, and opens their dashboard.
   - No \`sudo\` is required — \`/Users/Shared/mcpfs\` is created automatically with user-private \`0700\` permissions (pass \`--mountpoint ~/.mcpfs\` to mount elsewhere).
   - Only if the user is on a headless/remote machine where clicking the email link on another device cannot reach localhost, fall back to the 2-step code flow: \`mcpfs setup --email <email> --send-code\` then \`mcpfs setup --email <email> --code <CODE> --username <username>\`.
4. Once mounted, share \`https://<username>.mcpfs.xyz/mcp_servers\` where the user can connect any of
   409+ live-verified remote MCP servers or OAuth 2.0 & API-key REST connectors (Gmail, Google
   Calendar, Drive, Spotify, Strava, GitHub REST, Discord, Slack, Hetzner, Wise, or custom REST
   APIs).
5. Point out the rest of the web dashboard:
   - \`/agents\` & \`/agents/new\` — 4-step cloud agent setup (connect Cloudflare, Claude, and OpenAI / Codex once in **Settings → Providers**)
   - \`/skills\` — shared \`SKILL.md\` guides and scripts
   - \`/workspaces\` & \`/w/<name>\` — workspaces table + embedded Monaco IDE (\`⌘P\` Quick Open, \`⌘S\` secret-scanned save, Markdown preview, commit history)
   - \`/access\` & \`/activity\` (\`/activity/act_<base62>\`) — per-device/client/agent access scoping and searchable call logs (\`device:…\`, \`server:…\`, \`tool:…\`, \`status:error\`)
   - \`/settings\` — account-level AI providers and session revocation

## 3. Discover & migrate existing MCP configs

Check the user's machine for existing \`mcp.json\` and MCP client configs across **Claude Code,
Claude Desktop, Cursor, Codex, VS Code, Windsurf, Pi, and OpenCode**, and offer to migrate their
remote MCP servers into \`mcpfs\`:

\`\`\`sh
mcpfs migrate
\`\`\`

- \`mcpfs setup\` auto-detects these configs during onboarding and lets the user select which remote
  servers to migrate and re-authenticate cleanly in the cloud (so plaintext API keys and tokens can
  be removed from local config files).
- Run \`mcpfs migrate\` anytime later to scan for additional clients or newly added remote servers.
- You can also connect any remote MCP server directly from the terminal (OAuth opens in the browser
  and polls automatically; also supports \`--header\`, 1Password \`op://\`, and \`--cf-access\`):

\`\`\`sh
mcpfs add linear https://mcp.linear.app/mcp
\`\`\`

Migrating or adding a server compiles its tools into typed TypeScript modules under
\`/Users/Shared/mcpfs/servers/<name>/\`.

## 4. Execute tools via \`codemode\`

Use your \`codemode\` code-execution tool (never raw \`node\`) to import typed modules directly from
\`/Users/Shared/mcpfs/servers/<name>/index.ts\` and filter or compose results in code:

\`\`\`ts
import linear from "/Users/Shared/mcpfs/servers/linear/index.ts";

const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);
return open;
\`\`\`

## 5. Hosted agents & Cloud Code Mode (\`run_code\`)

For hosted or mobile agents without a local filesystem (Cloudflare Managed Agents, Claude Managed
Agents, Grokbot, Claude Desktop/iOS, ChatGPT), configure one single personal MCP URL over OAuth 2.1:

- URL: \`https://<username>.mcpfs.xyz/mcp\`
- Core tools: \`search_tools\`, \`describe_tool\`, \`call_tool\`, and **\`run_code\`** (runs multi-tool
  JS scripts via \`mcpfs.<server>.<tool>(args)\` in an isolated zero-egress cloud sandbox with full
  \`act_…\` audit logging)
- Account tools: \`list_mcp_servers\`, \`add_mcp_server\`, \`remove_mcp_server\`, \`sync_mcp_servers\`,
  \`list_workspaces\`, \`create_workspace\`, \`audit_log\`

## 6. Save skills and create workspaces

- Save reusable workflows and \`SKILL.md\` guides in \`/Users/Shared/mcpfs/skills/<skill-name>/\` so they sync across every machine and sandbox.
- Run \`mkdir /Users/Shared/mcpfs/workspace/<task>\` (or \`mcpfs workspace create <task>\`) to create an isolated, Git-backed workspace per task — also editable directly in the browser at \`/w/<task>\`.

## CLI commands

- \`npm install -g mcpfs-cli\` (or \`@mcpfs/cli\`) / \`cargo install mcpfs\` — install \`mcpfs\` globally on \`$PATH\`
- \`mcpfs setup --email <email> --username <username>\` — non-interactive setup: emails a 1-click sign-in link, waits for the click, installs the bundled skill, and mounts \`/Users/Shared/mcpfs/\`
- \`mcpfs setup\` — interactive sign-in, skill install, mount, and MCP config migration
- \`mcpfs migrate\` — discover existing \`mcp.json\` / MCP configs (Claude Code, Claude Desktop, Cursor, Codex, VS Code, Windsurf, Pi, OpenCode) and migrate selected remote MCP servers into \`mcpfs\`
- \`mcpfs create-worker [dir]\` — scaffold a ready-to-deploy self-hosted deployment on your own domain
- \`mcpfs add <name> <url>\` — connect an MCP server (OAuth auto-open/poll, \`--header\`, \`op://\`, \`--cf-access\`)
- \`mcpfs rm <name>\` — disconnect an MCP server and delete its stored credentials
- \`mcpfs ls\` — list connected MCP servers and sync status
- \`mcpfs sync\` — unified cloud + local sync for tool schemas and your mounted folder
- \`mcpfs skill --install\` — print or install the bundled agent skill
- \`mcpfs status\` — show account URL, mount health, synced servers, and active workspaces
- \`mcpfs whoami\` — show the currently signed-in account
- \`mcpfs workspace <ls|create|rm>\` — list, create, or remove isolated workspaces under \`/Users/Shared/mcpfs/workspace/\`
- \`mcpfs daemon start|stop|restart|status|logs\` (or \`mcpfs start|stop|restart\`) — manage the background mount service
- \`mcpfs logout\` — unmount and sign out
- \`mcpfs uninstall [--yes] [--keep-skills] [--all]\` — unmount and remove local service, config, and cache

Source: ${REPO_URL}
`;
