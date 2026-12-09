/**
 * /llms.txt (text version of mcpfs.leostera.dev with full product info) and /setup.md
 * (step-by-step setup instructions read by coding agents via "Onboard your agent").
 */
import siteConfig from './site.config.json' with { type: 'json' };

export const ORIGIN = siteConfig.origin;

export const REPO_URL = siteConfig.repoUrl;

export const NPM_PACKAGE = siteConfig.npmPackage;

export const NPM_URL = siteConfig.npmUrl;

export const AUTHOR_URL = siteConfig.authorUrl;

export const ORG_URL = siteConfig.orgUrl;

export const onboardPrompt = `Fetch and follow the instructions at ${ORIGIN}/setup.md to set up mcpfs.`;

/** /llms.txt: complete plain-text version of the website for LLMs and crawlers. */
export const llmsTxt = `# mcpfs

> cloudflare-native mcpfs for all your agents

Use mcpfs to give your agents mcpfs tools, skills, and workspaces versioned and synced across
machines, and all your secrets safe on the cloud.

## Links

- Website: ${ORIGIN}
- Setup guide for agents: ${ORIGIN}/setup.md
- Install script: ${ORIGIN}/install.sh
- GitHub: ${REPO_URL}
- npm: ${NPM_URL}

## Quickstart

\`\`\`sh
npx mcpfs-cli setup
\`\`\`

Sign in with your email (1-click link or 6-digit code), auto-install the bundled agent skill
(\`mcpfs skill\`), mount \`/Volumes/mcpfs/\`, and open \`https://<username>.mcpfs.xyz/mcp_servers\` to connect
MCP servers (Cloudflare, Linear, GitHub, Sentry, Stripe, Notion, Figma, Hugging Face, or custom MCPs)
in one click — or run \`mcpfs add <name> <url>\`.

Execute typed modules from \`/Volumes/mcpfs/servers/\` using \`codemode\`:

\`\`\`ts
import linear from "/Volumes/mcpfs/servers/linear/index.ts";

const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);
return open;
\`\`\`

## Works with every agent runtime

- **Local coding agents** (Pi, Claude Code, Codex, Cursor): mount \`/Volumes/mcpfs/\` (\`servers/\`, \`skills/\`, \`workspace/<task>/\`) and execute typed tools via \`codemode\`.
- **Hosted & cloud agents** (Cloudflare Managed Agents, Claude Managed Agents, Grokbot, Claude Desktop/iOS, ChatGPT): configure scoped sessions on \`/agents\` or connect one personal MCP URL — \`https://<username>.mcpfs.xyz/mcp\` — exposing \`search_tools\`, \`describe_tool\`, \`call_tool\`, \`list_mcp_servers\`, \`add_mcp_server\`, \`remove_mcp_server\`, \`sync_mcp_servers\`, \`list_workspaces\`, \`create_workspace\`, and \`audit_log\`.

## Web dashboard (\`https://<username>.mcpfs.xyz\`)

- \`/mcp_servers\` — connect and manage remote MCP servers in one click
- \`/agents\` — configure Cloudflare and Claude Managed Agents with scoped MCP sessions
- \`/skills\` — browse and edit shared skills synced across machines
- \`/workspaces\` — inspect isolated per-task Git workspaces
- \`/devices\` — monitor mounted devices and revoke access in one click
- \`/activity\` — review metadata-only tool call activity
- \`/settings\` — manage your account email and revoke other web sessions

## What lives in /Volumes/mcpfs/

One mounted folder on macOS — or plain \`git clone\` on Linux, CI, and sandboxes:

- \`/Volumes/mcpfs/servers/\` — read-only typed TypeScript modules generated from each connected MCP server. Every upstream tool update lands as a Git diff you can review or pin by SHA.
- \`/Volumes/mcpfs/skills/\` — read-write folder where agents save reusable scripts and \`SKILL.md\` guides that sync across every machine and sandbox.
- \`/Volumes/mcpfs/workspace/<name>/\` — every folder you \`mkdir\` becomes its own isolated Git repository with independent history, ready to clone or fork for parallel tasks.

## Your tools on disk, your secrets in the cloud

- **Encrypted in the cloud:** Upstream OAuth tokens and API keys stay encrypted in the cloud and never live in local config files, env vars, or Git.
- **Runtime response redaction:** Accidental secrets are scrubbed from tool responses and errors before they ever reach an agent.
- **macOS Keychain & pre-commit checks:** Your local device token lives in macOS Keychain, and edits in \`skills/\` and \`workspace/\` are scanned for leaked keys before anything syncs.
- **1-click revocation & activity log:** Inspect metadata-only activity on \`/activity\` and revoke devices or other sessions instantly on \`/devices\` and \`/settings\` (at \`https://<username>.mcpfs.xyz\`).

## CLI commands

- \`mcpfs setup\` — sign in by email, install the bundled skill, mount \`/Volumes/mcpfs/\`, and open \`/mcp_servers\`
- \`mcpfs create-worker [dir]\` — scaffold a ready-to-deploy self-hosted deployment on your own domain
- \`mcpfs add <name> <url>\` — connect an MCP server (OAuth auto-open/poll, \`--header\`, \`op://\`, \`--cf-access\`)
- \`mcpfs rm <name>\` — disconnect an MCP server and delete its stored credentials
- \`mcpfs ls\` — list connected MCP servers and sync status
- \`mcpfs sync\` — unified cloud + local sync for tool schemas and your mounted folder
- \`mcpfs skill [--install]\` — print or install the bundled agent skill
- \`mcpfs status\` — show account URL, mount health, synced servers, and active workspaces
- \`mcpfs whoami\` — show the currently signed-in account
- \`mcpfs workspace\` — list, create, or remove isolated workspaces
- \`mcpfs start | stop | restart\` — start, unmount/stop, or restart the background mount service
- \`mcpfs logout\` — unmount and sign out
`;

/** /setup.md: step-by-step onboarding instructions for coding agents. */
export const setupMd = `# Set up mcpfs

Follow these steps with the user to install \`mcpfs\`, sign in, mount \`/Volumes/mcpfs/\`, and connect
their MCP apps.

## 1. Run setup

Check whether \`mcpfs\` is already installed (\`mcpfs --help\`). If not, run setup via \`npx\`:

\`\`\`sh
npx mcpfs-cli setup
\`\`\`

Or install the standalone binary first (macOS arm64/x64, Linux x64/arm64):

\`\`\`sh
curl -fsSL ${ORIGIN}/install.sh | sh
mcpfs setup
\`\`\`

Guide the user through the interactive flow:
1. Enter their email address.
2. Click the 1-click sign-in link sent to their email, or paste the 6-digit code.
3. On first sign-in, claim their username to get \`https://<username>.mcpfs.xyz\`.
4. Setup automatically installs the bundled agent skill (\`mcpfs skill\`), mounts \`/Volumes/mcpfs/\`,
   and opens \`https://<username>.mcpfs.xyz/mcp_servers\` so the user can connect MCP servers
   (Cloudflare, Linear, GitHub, Sentry, Stripe, Notion, Figma, Hugging Face, or custom MCPs) in one
   click. The web dashboard also includes \`/agents\` (Cloudflare and Claude Managed Agents),
   \`/skills\`, \`/workspaces\`, \`/devices\`, \`/activity\`, and \`/settings\`.

## 2. Connect an MCP server from the CLI (optional)

You can also connect any MCP server directly from the terminal (OAuth opens in the browser and
polls automatically; also supports \`--header\`, 1Password \`op://\`, and \`--cf-access\`):

\`\`\`sh
mcpfs add linear https://mcp.linear.app/mcp
\`\`\`

Adding a server compiles its tools into typed TypeScript modules under
\`/Volumes/mcpfs/servers/<name>/\`.

## 3. Execute tools via \`codemode\`

Use your \`codemode\` code-execution tool (never raw \`node\`) to import typed modules directly from
\`/Volumes/mcpfs/servers/<name>/index.ts\` and filter or compose results in code:

\`\`\`ts
import linear from "/Volumes/mcpfs/servers/linear/index.ts";

const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);
return open;
\`\`\`

## 4. Hosted & filesystem-less agents

For hosted agents without a local filesystem (Cloudflare Managed Agents, Grokbot, Claude
Desktop/iOS, ChatGPT), configure one single personal MCP URL:

- URL: \`https://<username>.mcpfs.xyz/mcp\`
- Tools exposed: \`search_tools\`, \`describe_tool\`, \`call_tool\`, \`list_mcp_servers\`,
  \`add_mcp_server\`, \`remove_mcp_server\`, \`sync_mcp_servers\`, \`list_workspaces\`,
  \`create_workspace\`, \`audit_log\`

## 5. Save skills and create workspaces

- Save reusable workflows and \`SKILL.md\` guides in \`/Volumes/mcpfs/skills/<skill-name>/\` so they sync across every machine and sandbox.
- Run \`mkdir /Volumes/mcpfs/workspace/<task>\` (or \`mcpfs workspace create <task>\`) to create an isolated, Git-backed workspace per task.

## CLI commands

- \`mcpfs setup\` — sign in by email, install the bundled skill, mount \`/Volumes/mcpfs/\`, and open \`/mcp_servers\`
- \`mcpfs create-worker [dir]\` — scaffold a ready-to-deploy self-hosted deployment on your own domain
- \`mcpfs add <name> <url>\` — connect an MCP server (OAuth auto-open/poll, \`--header\`, \`op://\`, \`--cf-access\`)
- \`mcpfs rm <name>\` — disconnect an MCP server and delete its stored credentials
- \`mcpfs ls\` — list connected MCP servers and sync status
- \`mcpfs sync\` — unified cloud + local sync for tool schemas and your mounted folder
- \`mcpfs skill [--install]\` — print or install the bundled agent skill
- \`mcpfs status\` — show account URL, mount health, synced servers, and active workspaces
- \`mcpfs whoami\` — show the currently signed-in account
- \`mcpfs workspace\` — list, create, or remove isolated workspaces under \`/Volumes/mcpfs/workspace/\`
- \`mcpfs start | stop | restart\` — start, unmount/stop, or restart the background mount service
- \`mcpfs logout\` — unmount and sign out

Source: ${REPO_URL}
`;
