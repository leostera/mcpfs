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

export const onboarding = `# mcpfs: remote MCP servers as Git folders & native macOS volumes

mcpfs compiles a Pack of remote MCP servers into one Git-versioned repository backed by Cloudflare
Artifacts. Upstream auth headers stay sealed inside a durability-backed Durable Object on
Cloudflare — never on laptops and never in Git. Every upstream schema change becomes a reviewable
\`git diff\` that can be pinned by commit SHA.

Consume a synced Pack either with plain \`git clone\` anywhere (zero FUSE) or as a native macOS
volume backed by macOS's built-in loopback NFSv3 (zero \`sudo\`, zero macFUSE, zero Docker) with
live \`cat\` hydration for dynamic resources and URI templates.

## Install

First check whether the CLI is already installed: \`mcpfs --help\`. If it prints usage, skip to
Authenticate.

Install the CLI from npm (package name \`mcpfs-cli\`, binary name \`mcpfs\`):

\`\`\`sh
npm install -g mcpfs-cli
mcpfs --help
\`\`\`

Or install a prebuilt release binary directly (macOS arm64/x64, Linux x64/arm64):

\`\`\`sh
curl -fsSL ${ORIGIN}/install.sh | sh
mcpfs --help
\`\`\`

## Authenticate

Sign in to your mcpfs Cloudflare gateway (defaults to Cloudflare Access via \`cloudflared\` on
HTTPS URLs, or pass \`--token\` for bearer auth):

\`\`\`sh
mcpfs login https://mcpfs.example.com --access
mcpfs whoami
\`\`\`

Use \`mcpfs logout\` to clear saved local credentials.

## Configure & sync a Pack

Register one or more upstream MCP servers in a Pack, then sync it to Cloudflare Artifacts:

\`\`\`sh
mcpfs add dev cfdocs https://docs.mcp.cloudflare.com/mcp --sync
mcpfs add dev internal https://mcp.internal.example/mcp \\
  --header "Authorization=Bearer $UPSTREAM_TOKEN" \\
  --static docs://welcome \\
  --sync
mcpfs show dev
\`\`\`

Or apply a declarative JSON file:

\`\`\`sh
mcpfs apply dev -f pack.json --sync
\`\`\`

Manage Packs with:
- \`mcpfs add <pack> <name> <mcp-url> [--header K=V] [--static URI] [--resource URI] [--sync]\`
- \`mcpfs rm <pack> <name>\`
- \`mcpfs apply <pack> -f <file.json> [--sync]\`
- \`mcpfs show <pack>\`
- \`mcpfs sync <pack>\`

Syncing commits the projected tree to Cloudflare Artifacts and prints the new commit SHA. If the
Pack is already mounted on macOS, \`mcpfs sync\` automatically signals the mount daemon via
\`SIGHUP\` to swap to the new commit in place.

## Mount natively on macOS (or git clone anywhere)

Mount a Pack to \`~/mcpfs/<pack>\` via loopback NFSv3 (no \`sudo\`, no macFUSE, no Docker):

\`\`\`sh
mcpfs mount dev
mcpfs status
\`\`\`

Volume lifecycle commands:
- \`mcpfs mount <pack> [--dir <path>] [--sync] [--foreground]\`
- \`mcpfs status\` — list mounted volumes, PIDs, and current Artifacts HEAD commit
- \`mcpfs refresh <pack> [--sync]\` — pull the latest Artifacts commit into the mounted volume via \`SIGHUP\`
- \`mcpfs logs <pack>\` — inspect mount daemon logs
- \`mcpfs unmount <pack | --all>\` — cleanly unmount and stop the daemon

On Linux, CI, or sandboxed environments without a mount, plain \`git clone\` of the Artifacts
repository gives you the exact same tree of executable tool scripts, static resources, skills, and
runnable dynamic resource sentinels with zero FUSE.

## Work inside a mounted Pack

Every synced Pack has a deterministic layout:

- \`./search [query]\` — offline search over tools, resources, and skills (supports \`--tools\`, \`--resources\`, \`--skills\`)
- \`./tools/<name> --help\` — offline usage and full JSON Schema embedded directly in the script
- \`./tools/<name> --flag value\` — execute the tool through your authenticated Cloudflare gateway
- \`cat resources/<path>\` — reads static snapshots from Git, or hydrates dynamic resource sentinels live on a mounted volume
- \`cat resources/records/team/42\` — hydrates URI templates (\`resources/records/team/:id\`) live on \`cat\`
- \`skills/<name>/SKILL.md\` — static skill files ready to read into agent context
- \`mcpfs.json\` — full catalog metadata with zero secrets

## Security invariants

- Upstream MCP headers and secrets are stored only inside the durability-backed Durable Object on Cloudflare.
- Zero secrets or tokens are ever written into projected files or committed to Cloudflare Artifacts Git history.
- Every upstream schema change is auditable with \`git diff\` and pinnable by commit SHA.

Source: ${REPO_URL}
`;
