/**
 * /llms.txt: plain-text setup and usage guide for coding agents when someone pastes the
 * onboarding prompt from mcpfs.leostera.dev.
 */
import siteConfig from './site.config.json' with { type: 'json' };

export const ORIGIN = siteConfig.origin;

export const REPO_URL = siteConfig.repoUrl;

export const NPM_PACKAGE = siteConfig.npmPackage;

export const NPM_URL = siteConfig.npmUrl;

export const AUTHOR_URL = siteConfig.authorUrl;

export const ORG_URL = siteConfig.orgUrl;

export const onboardPrompt = `Fetch and follow the instructions at ${ORIGIN}/llms.txt to set up mcpfs.`;

export const onboarding = `# mcpfs: self-hostable mcpfs for all your agents

mcpfs mounts your remote MCP servers as typed TypeScript modules under \`/Volumes/mcpfs/\` on
macOS — or lets you \`git clone\` them in Linux, CI, and sandboxes.

Instead of loading huge tool definitions and raw JSON payloads into every agent prompt, import
typed modules from \`/Volumes/mcpfs/servers/\`, filter and compose in TypeScript, save reusable
scripts in \`/Volumes/mcpfs/skills/\`, and create isolated Git-backed workspaces under
\`/Volumes/mcpfs/workspace/<name>/\`.

## Quickstart

Run setup once and connect your first MCP server:

\`\`\`sh
npx mcpfs-cli setup
mcpfs add linear https://mcp.linear.app/mcp
\`\`\`

During \`setup\`:
1. Enter your email address.
2. Click the sign-in link in your email or paste the 6-digit code.
3. On first sign-in, claim your username to get \`${ORIGIN}/u/<username>\`.
4. \`/Volumes/mcpfs/\` mounts automatically and is ready for your agents.

Or install the standalone binary directly (macOS arm64/x64, Linux x64/arm64):

\`\`\`sh
curl -fsSL ${ORIGIN}/install.sh | sh
mcpfs setup
\`\`\`

Then write TypeScript directly against \`/Volumes/mcpfs/\`:

\`\`\`ts
import linear from "/Volumes/mcpfs/servers/linear";
const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);
\`\`\`

## Inside /Volumes/mcpfs/

- \`/Volumes/mcpfs/servers/\` — read-only typed \`.ts\` modules generated from each connected MCP server. Every upstream tool update is a reviewable \`git diff\` and pinnable by commit SHA.
- \`/Volumes/mcpfs/skills/\` — read-write folder where agents save reusable TypeScript scripts and \`SKILL.md\` guides that sync across all your machines and sandboxes.
- \`/Volumes/mcpfs/workspace/<name>/\` — every folder you \`mkdir\` is its own isolated Git repository with independent history, ready to clone or fork for parallel tasks.

## Sandboxes & CI

On Linux, CI runners, or ephemeral sandboxes without a macOS mount, \`git clone\` your \`servers\`,
\`skills\`, or \`workspace/<name>\` repositories directly and run the same TypeScript modules.

## CLI commands

- \`npx mcpfs-cli setup\` — sign in by email (magic link or code), claim \`${ORIGIN}/u/<username>\`, and mount \`/Volumes/mcpfs/\`
- \`mcpfs add <name> <mcp-url>\` — connect an MCP server and generate typed \`.ts\` modules under \`/Volumes/mcpfs/servers/<name>/\`
- \`mcpfs ls\` — list connected MCP servers and sync status
- \`mcpfs sync\` — refresh upstream tool definitions and commit any TypeScript diffs
- \`mcpfs rm <name>\` — disconnect an MCP server and delete its stored credentials
- \`mcpfs status\` — show your account URL, mount status, connected servers, and workspaces
- \`mcpfs logout\` — sign out this device and remove local session credentials

## Security: schemas for agents, secrets for humans

- Upstream OAuth tokens and API keys never live on your laptop or in Git history.
- Tool responses and errors are automatically scrubbed of accidental secret leaks before reaching an agent.
- Edits in \`skills/\` and \`workspace/\` are scanned for leaked keys before anything syncs.

Source: ${REPO_URL}
`;
