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

Use mcpfs-cli to give your agents mcpfs tools, skills, and workspaces versioned and synced across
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
mcpfs add linear https://mcp.linear.app/mcp
\`\`\`

Then import typed TypeScript modules directly from \`/Volumes/mcpfs/servers/\`:

\`\`\`ts
import linear from "/Volumes/mcpfs/servers/linear";

const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);
\`\`\`

## What lives in /Volumes/mcpfs/

One mounted folder on macOS — or plain \`git clone\` on Linux, CI, and sandboxes:

- \`/Volumes/mcpfs/servers/\` — read-only typed TypeScript modules generated from each connected MCP server. Every upstream tool update lands as a Git diff you can review or pin by SHA.
- \`/Volumes/mcpfs/skills/\` — read-write folder where agents save reusable scripts and \`SKILL.md\` guides that sync across every machine and sandbox.
- \`/Volumes/mcpfs/workspace/<name>/\` — every folder you \`mkdir\` becomes its own isolated Git repository with independent history, ready to clone or fork for parallel tasks.

## Your tools on disk, your secrets in the cloud

- **Zero credentials on disk:** Upstream OAuth tokens and API keys never live in local config files, env vars, or Git.
- **Scrubbed responses:** Accidental secrets are stripped from tool responses and errors before they ever reach an agent.
- **Pre-commit leak checks:** Edits in \`skills/\` and \`workspace/\` are scanned for leaked keys before anything syncs.

## Mount on macOS or clone anywhere

Both \`/Volumes/mcpfs/\` (macOS) and \`git clone\` (Linux, CI, sandboxes) give agents:
- Typed TypeScript imports for every connected MCP server
- OAuth tokens and API keys kept off local machines
- Upstream tool changes reviewable with \`git diff\`
- Shared \`skills/\` synced across machines and sandboxes
- Isolated Git repositories per \`workspace/\` folder
- No per-agent MCP client config required
`;

/** /setup.md: step-by-step onboarding instructions for coding agents. */
export const setupMd = `# Set up mcpfs

Follow these steps with the user to install \`mcpfs\`, sign in, mount \`/Volumes/mcpfs/\`, and connect
their first MCP server.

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

Guide the user through the interactive prompts:
1. Enter their email address.
2. Click the sign-in link sent to their email, or paste the 6-digit code.
3. On first sign-in, choose a username to claim \`https://<username>.mcpfs.xyz\`.
4. Confirm \`/Volumes/mcpfs/\` is mounted and ready (\`mcpfs status\`).

## 2. Connect an MCP server

Ask the user which MCP server they want to connect first, then add it:

\`\`\`sh
mcpfs add linear https://mcp.linear.app/mcp
\`\`\`

Adding a server compiles its tools into typed TypeScript modules under
\`/Volumes/mcpfs/servers/<name>/\`.

## 3. Use tools from TypeScript

Import connected servers directly from \`/Volumes/mcpfs/servers/\`:

\`\`\`ts
import linear from "/Volumes/mcpfs/servers/linear";

const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);
\`\`\`

## 4. Save skills and create workspaces

- Save reusable workflows and \`SKILL.md\` guides in \`/Volumes/mcpfs/skills/<skill-name>/\` so they sync across every machine and sandbox.
- Run \`mkdir /Volumes/mcpfs/workspace/<task>\` to create an isolated, Git-backed workspace per task.

## Useful commands

- \`npx mcpfs-cli setup\` — sign in by email, claim \`https://<username>.mcpfs.xyz\`, and mount \`/Volumes/mcpfs/\`
- \`mcpfs add <name> <mcp-url>\` — connect an MCP server and generate \`/Volumes/mcpfs/servers/<name>/\`
- \`mcpfs ls\` — list connected MCP servers and sync status
- \`mcpfs sync\` — refresh upstream tool definitions and commit any TypeScript diffs
- \`mcpfs rm <name>\` — disconnect an MCP server and delete its stored credentials
- \`mcpfs status\` — show account URL, mount status, connected servers, and workspaces
- \`mcpfs logout\` — sign out this device and remove local session credentials

## Sandboxes & CI

On Linux, CI runners, or sandboxes without a macOS mount, \`git clone\` the \`servers\`, \`skills\`,
or \`workspace/<name>\` repositories directly and import the same TypeScript modules.

Source: ${REPO_URL}
`;
