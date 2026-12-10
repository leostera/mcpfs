/**
 * Canonical agent setup instructions served at https://mcpfs.xyz/setup.md.
 */

const DOCS_DOMAIN = "mcpfs.leostera.dev";
const REPO_PATH = "github.com/leostera/mcpfs";
const DOCS_ORIGIN = `https://${DOCS_DOMAIN}`;
const REPO_URL = `https://${REPO_PATH}`;

export const SETUP_GUIDE_MD = `# Set up mcpfs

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
curl -fsSL ${DOCS_ORIGIN}/install.sh | sh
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
   - \`/devices\` & \`/activity\` (\`/activity/act_<base62>\`) — device management and searchable call logs (\`device:…\`, \`server:…\`, \`tool:…\`, \`status:error\`)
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
