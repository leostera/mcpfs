export const SITE_ORIGIN = "https://mcpfs.xyz";
export const REPO_URL = "https://github.com/leostera/mcpfs";
export const NPM_URL = "https://www.npmjs.com/package/mcpfs-cli";
export const AUTHOR_URL = "https://github.com/leostera";
export const ORG_URL = "https://cloudflare.com";
export const SETUP_GUIDE_URL = `${SITE_ORIGIN}/setup.md`;

export const LLMS_TXT = `# mcpfs

> A filesystem for every agent, tool, skill, and event.

mcpfs mounts your connected MCP servers, versioned agent skills, and Git workspaces into a single local directory (\`/Users/Shared/mcpfs\`), keeps every OAuth token and API key encrypted in the cloud, and delivers real-time SEP-3415 (\`io.modelcontextprotocol/events\`) webhooks across machines and cloud agents.

## Quickstart

Install the CLI:

\`\`\`sh
curl -fsSL https://mcpfs.xyz/install.sh | sh
# or: npm i -g mcpfs-cli
\`\`\`

Sign in and mount your account:

\`\`\`sh
mcpfs setup
mcpfs add linear https://mcp.linear.app/mcp
mcpfs sync
\`\`\`

## Directory Layout (\`/Users/Shared/mcpfs\`)

- \`/Users/Shared/mcpfs/servers/<name>/*.ts\` — Typed TypeScript bindings for every tool and resource on each connected MCP server, plus \`servers/index.ts\` with \`searchTools()\` (FTS5 stemmed + trigram typo-tolerant search).
- \`/Users/Shared/mcpfs/skills/<name>/SKILL.md\` — Versioned agent skills synced across all your machines via Git, editable locally or in the browser with commit history and one-click restore.
- \`/Users/Shared/mcpfs/workspace/<name>/<branch>/\` — Real Git worktrees for shared agent workspaces, with branch switching, GitHub/GitLab import & export, and browser editing.

## Key Capabilities

1. **Zero secrets on disk:** OAuth tokens (including OAuth Client ID Metadata Documents / CIMD), bearer headers, and webhook secrets stay encrypted on your account. Local files only call through the authenticated local daemon.
2. **Code Mode (local & cloud):** Agents import typed tool modules instead of stuffing hundreds of JSON schemas into the prompt. Cloud agents can also connect directly to \`https://<account>.mcpfs.xyz/mcp\` and run \`search_tools\`, \`call_tool\`, or \`run_code\`.
3. **SEP-3415 MCP Events (\`io.modelcontextprotocol/events\`):**
   - Outbound SEP-3415 server on \`/mcp\` supporting \`events/list\`, \`events/poll\`, \`events/subscribe\`, and \`events/unsubscribe\` with Standard Webhooks signing (\`webhook-id\`, \`webhook-timestamp\`, \`webhook-signature\`, \`X-MCP-Subscription-Id\`).
   - Upstream SEP-3415 relay client: \`mcpfs sync\` auto-detects \`io.modelcontextprotocol/events\` on upstream MCP servers, publishes \`/.well-known/mcp-webhook-receiver.json\`, auto-subscribes to webhook-capable events, and relays verified occurrences into \`upstream.event\`.
   - Preserves and emits \`_meta["io.modelcontextprotocol/display"]\` presentation badges.
   - Stream live events locally with \`mcpfs events watch\`.
4. **Access control & audit trail:** Scope individual devices or agent sessions to specific servers, skills, and workspaces at \`https://<account>.mcpfs.xyz/access\`, and inspect every tool call in \`/activity\`.

## Links

- Home: https://mcpfs.xyz
- Agent setup guide: https://mcpfs.xyz/setup.md
- Changelog: https://mcpfs.xyz/changelog
- Install script: https://mcpfs.xyz/install.sh
- Privacy notice: https://mcpfs.xyz/privacy
- Sign in: https://mcpfs.xyz/auth/login
- GitHub: https://github.com/leostera/mcpfs
- npm: https://www.npmjs.com/package/mcpfs-cli
`;
