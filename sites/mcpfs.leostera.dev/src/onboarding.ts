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

## Quickstart (2 commands)

Run \`npx mcpfs-cli setup\` and connect your first MCP server:

\`\`\`sh
npx mcpfs-cli setup
mcpfs add linear https://mcp.linear.app/mcp
\`\`\`

During \`setup\`:
1. Enter your email address.
2. Click the sign-in link in your email or paste the 6-digit code.
3. On first sign-in, claim your username to get \`${ORIGIN}/u/<username>\`.
4. \`/Volumes/mcpfs/\` mounts automatically and is ready for your agents.

Or install a prebuilt release binary directly (macOS arm64/x64, Linux x64/arm64):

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

## The 3 Artifacts-backed folders under /Volumes/mcpfs/

1. \`/Volumes/mcpfs/servers/\` — read-only Cloudflare Artifacts repo
   - Typed \`.ts\` modules compiled from each MCP server's JSON Schema (with \`/Volumes/mcpfs/client.ts\`).
   - Every upstream schema change lands as a \`git diff\` and is pinnable by commit SHA.
   - Import directly: \`import linear from "/Volumes/mcpfs/servers/linear"\`.

2. \`/Volumes/mcpfs/skills/\` — read-write Cloudflare Artifacts repo
   - Save reusable TypeScript scripts and \`SKILL.md\` guides here.
   - Changes are leak-scanned and automatically synced across every machine and sandbox.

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

- \`npx mcpfs-cli setup\` — sign in by email (magic link or code), claim \`${ORIGIN}/u/<username>\`, and mount \`/Volumes/mcpfs/\`
- \`mcpfs add <name> <mcp-url>\` — connect an upstream MCP server and compile typed \`.ts\` modules in \`/Volumes/mcpfs/servers/<name>/\`
- \`mcpfs ls\` — list connected MCP servers and sync status
- \`mcpfs sync\` — re-discover upstream schemas and commit any TypeScript diffs
- \`mcpfs rm <name>\` — remove an upstream MCP server and delete its stored credentials
- \`mcpfs status\` — inspect account URL, mount health, synced servers, and active workspaces
- \`mcpfs logout\` — revoke this device session and clear saved credentials

## Varlock-grade secret safety

Schemas for agents, secrets for humans:

- **Keychain-only device token:** setup stores the device token in macOS Keychain — never plaintext on disk.
- **Local Unix socket RPC:** \`/Volumes/mcpfs/client.ts\` calls \`mcpfsd\` over a local Unix socket; agents never hold credentials or talk to upstream MCP servers directly.
- **Cloudflare-only AES-GCM decryption:** \`AccountDO\` decrypts upstream OAuth tokens and API keys via AES-GCM inside Cloudflare only.
- **Response & error scrubbing:** \`AccountDO\` scrubs secrets (\`>=12 chars\`) from all RPC responses and error messages before they return to the client.
- **Pre-commit leak scanning:** \`mcpfsd\` leak-scans \`skills/\` and \`workspace/\` before committing anything to Cloudflare Artifacts.

Source: ${REPO_URL}
`;
