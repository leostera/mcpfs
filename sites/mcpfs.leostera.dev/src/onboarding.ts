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

export const onboarding = `# mcpfs: Code execution with MCP — as a service on Cloudflare Artifacts

mcpfs turns Anthropic's "Code execution with MCP" filesystem into a hosted service on Cloudflare
Artifacts. Every remote MCP server compiles into typed TypeScript modules inside one mounted volume
at \`/Volumes/mcpfs/\` on macOS — or plain \`git clone\` in any Cloudflare Sandbox or CI runner.

Instead of loading dozens of tool schemas and raw JSON payloads into your context window, import
typed modules from \`/Volumes/mcpfs/servers/\`, filter and compose in TypeScript, save reusable
scripts in \`/Volumes/mcpfs/skills/\`, and create isolated per-task Git repos under
\`/Volumes/mcpfs/workspace/<folder>/\`.

## Quickstart (3 commands)

First check whether the CLI is already installed: \`mcpfs --help\`. If it prints usage, skip the
install step.

\`\`\`sh
npm i -g mcpfs-cli
mcpfs login https://mcpfs.yourdomain.com
mcpfs add linear https://mcp.linear.app/mcp
\`\`\`

Or install a prebuilt release binary directly (macOS arm64/x64, Linux x64/arm64):

\`\`\`sh
curl -fsSL ${ORIGIN}/install.sh | sh
\`\`\`

Then write TypeScript directly against \`/Volumes/mcpfs/\`:

\`\`\`ts
import linear from "/Volumes/mcpfs/servers/linear";
const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);
\`\`\`

## The 3 Artifacts-backed folders under /Volumes/mcpfs/

1. \`/Volumes/mcpfs/servers/\` — read-only Cloudflare Artifacts repo
   - Typed \`.ts\` modules compiled from each MCP server's JSON Schema, plus \`client.ts\`.
   - Every upstream schema change lands as a \`git diff\` and is pinnable by commit SHA.
   - Import directly: \`import linear from "/Volumes/mcpfs/servers/linear"\`.

2. \`/Volumes/mcpfs/skills/\` — read-write Cloudflare Artifacts repo
   - Save reusable TypeScript scripts and \`SKILL.md\` guides here.
   - Changes are leak-scanned by \`mcpfsd\` and automatically synced across every machine and sandbox.

3. \`/Volumes/mcpfs/workspace/<folder>/\` — one Cloudflare Artifacts repo per folder
   - Running \`mkdir /Volumes/mcpfs/workspace/<task>\` provisions a dedicated Cloudflare Artifacts repo.
   - Effectively infinite isolated workspace storage with per-task Git history and instant \`repo.fork()\`.

## Cloudflare Sandboxes & CI (git clone)

On Linux, CI runners, or ephemeral Cloudflare Sandboxes without a macOS mount, clone the Artifacts
repositories directly with standard \`git clone\`:
- Clone \`servers\` at a pinned commit SHA for reproducible typed tool modules.
- Clone \`skills\` to reuse your team's \`SKILL.md\` guides and TypeScript workflows.
- Clone or fork (\`repo.fork()\`) any \`workspace/<folder>\` repository per agent task.

## CLI commands

- \`mcpfs login <gateway-url>\` — authenticate and save the device token in macOS Keychain; mounts \`/Volumes/mcpfs/\`
- \`mcpfs whoami\` — show the current authenticated account and gateway
- \`mcpfs logout\` — revoke and remove the device token from macOS Keychain
- \`mcpfs add <name> <mcp-url>\` — connect an upstream MCP server (OAuth or API key encrypted in \`AccountDO\`) and compile typed \`.ts\` modules
- \`mcpfs rm <name>\` — remove an upstream MCP server and regenerate \`servers/\`
- \`mcpfs ls\` — list connected MCP servers and their current Artifacts commit SHA
- \`mcpfs sync\` — re-discover upstream schemas and commit any TypeScript diffs to Cloudflare Artifacts
- \`mcpfs mount\` / \`mcpfs unmount\` — mount or unmount \`/Volumes/mcpfs/\` via \`mcpfsd\` (zero \`sudo\`, zero macFUSE)
- \`mcpfs status\` — inspect \`mcpfsd\`, \`/Volumes/mcpfs/\` mount health, and synced commits
- \`mcpfs logs\` — view \`mcpfsd\` daemon logs

## Varlock-grade secret safety

Schemas for agents, secrets for humans:

- **Keychain-only device token:** \`mcpfs login\` stores the device token in macOS Keychain — never plaintext on disk.
- **Local Unix socket RPC:** \`/Volumes/mcpfs/servers/client.ts\` calls \`mcpfsd\` over a local Unix socket; agents never hold credentials or talk to upstream MCP servers directly.
- **Cloudflare-only AES-GCM decryption:** \`AccountDO\` decrypts upstream OAuth tokens and API keys via AES-GCM inside Cloudflare only.
- **Response & error scrubbing:** \`AccountDO\` scrubs secrets (\`>=12 chars\`) from all RPC responses and error messages before they return to the client.
- **Pre-commit leak scanning:** \`mcpfsd\` leak-scans \`skills/\` and \`workspace/\` before committing anything to Cloudflare Artifacts.

Source: ${REPO_URL}
`;
