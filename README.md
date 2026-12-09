# mcpfs

Use `mcpfs` to give your agents `mcpfs` tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.

Mount all your remote MCP servers as typed TypeScript files under `/Volumes/mcpfs/` for local coding agents — or plug one personal MCP URL (`https://<username>.mcpfs.xyz/mcp`) into hosted and filesystem-less agents.

## Quickstart

Run one command to sign in, install the bundled agent skill, mount `/Volumes/mcpfs/`, and open your personal apps dashboard:

```bash
npx mcpfs-cli setup
```

During setup:
1. Enter your email and confirm via the 1-click link or 6-digit code.
2. Claim your username (`https://<username>.mcpfs.xyz`) on first sign-in.
3. `mcpfs` automatically installs its bundled agent skill (`mcpfs skill`), mounts `/Volumes/mcpfs/`, and opens **`https://<username>.mcpfs.xyz/mcp_servers`** so you can connect MCP servers (Cloudflare, Linear, GitHub, Sentry, Stripe, Notion, Figma, Hugging Face, or any custom MCP) in one click.

You can also connect any MCP server directly from your terminal:

```bash
mcpfs add linear https://mcp.linear.app/mcp
```

Then any coding agent executes typed modules from `/Volumes/mcpfs/servers/` via `codemode` — filtering and composing in code instead of flooding context with huge tool schemas or raw payloads:

```ts
import linear from "/Volumes/mcpfs/servers/linear/index.ts";

const urgent = (await linear.listIssues({ team: "ENG" }))
  .filter((issue) => issue.priority <= 2);

return urgent.slice(0, 5);
```

## Works with every agent runtime

- **Local coding agents** (Pi, Claude Code, Codex, Cursor): mount `/Volumes/mcpfs/` (`servers/`, `skills/`, `workspace/<task>/`) and execute typed server modules via `codemode`. On Linux, CI, or sandboxes without a mount, plain `git clone` gives you the same files.
- **Hosted & cloud agents** (Cloudflare Managed Agents, Claude Managed Agents, Grokbot, Claude Desktop/iOS, ChatGPT): configure scoped sessions on **`/agents`** or connect one single personal MCP URL — **`https://<username>.mcpfs.xyz/mcp`** — exposing:
  - Tool discovery & execution: `search_tools`, `describe_tool`, `call_tool`
  - Server management: `list_mcp_servers`, `add_mcp_server`, `remove_mcp_server`, `sync_mcp_servers`
  - Workspaces & visibility: `list_workspaces`, `create_workspace`, `audit_log`

## Web dashboard (`https://<username>.mcpfs.xyz`)

- **`/mcp_servers`** — connect and manage remote MCP servers in one click
- **`/agents`** — launch and manage Cloudflare and Claude Managed Agents with scoped MCP sessions
- **`/skills`** — browse and edit shared `SKILL.md` guides and scripts synced across machines
- **`/workspaces`** — inspect isolated per-task Git workspaces
- **`/devices`** — monitor mounted devices and revoke access immediately
- **`/activity`** — review metadata-only tool call activity
- **`/settings`** — manage account settings and revoke other web sessions

## What lives in `/Volumes/mcpfs/`

```text
/Volumes/mcpfs/
├── servers/                 # read-only typed TypeScript modules for your connected MCP servers
│   ├── linear/
│   │   ├── index.ts
│   │   ├── listIssues.ts
│   │   └── createIssue.ts
│   └── cfdocs/
│       └── index.ts
├── skills/                  # read-write reusable scripts and SKILL.md synced everywhere
│   └── triage-urgent/
│       ├── SKILL.md
│       └── run.ts
└── workspace/               # every subfolder is its own isolated Git repository
    ├── eng-sprint-42/
    └── incident-881/
```

- **`servers/` (read-only):** Typed `.ts` modules compiled from each connected MCP server. Every upstream tool change lands as a Git diff you can inspect and pin by commit SHA.
- **`skills/` (read-write):** Save reusable helper scripts and `SKILL.md` guides that sync across every machine and sandbox.
- **`workspace/<name>/` (isolated per-task repos):** Every folder you `mkdir` becomes its own isolated Git repository with independent history, ready to clone or fork for parallel tasks.

## Your tools on disk, your secrets in the cloud

- **Upstream credentials encrypted in the cloud:** OAuth tokens and API keys never live in local config files, environment variables, or Git.
- **Runtime response redaction:** Accidental secrets are automatically scrubbed from tool responses and errors before they ever reach an agent.
- **Device token in macOS Keychain:** Local device credentials stay in macOS Keychain — never plaintext on disk.
- **Pre-commit secret scanning:** Edits in `skills/` and `workspace/` are scanned for leaked keys before anything syncs.
- **1-click revocation & activity log:** Review metadata-only tool activity on **`/activity`**, revoke any device on **`/devices`**, and revoke other web sessions on **`/settings`** (at `https://<username>.mcpfs.xyz`).
- **No secrets in shell history:** `mcpfs add` supports automatic OAuth browser sign-in with polling, hidden prompts, `--header`, 1Password `op://` references, and `--cf-access`.

## CLI reference

| Command | What it does |
| --- | --- |
| `npx mcpfs-cli setup` | Sign in by email (link or 6-digit code), install the bundled skill, mount `/Volumes/mcpfs/`, and open `/mcp_servers` |
| `mcpfs create-worker [dir]` | Scaffold a ready-to-deploy self-hosted deployment on your own domain |
| `mcpfs add <name> <url>` | Connect an MCP server (OAuth auto-open/poll, `--header`, `op://`, `--cf-access`) |
| `mcpfs rm <name>` | Disconnect an MCP server and delete its stored credentials |
| `mcpfs ls` | List connected MCP servers and sync status |
| `mcpfs sync` | Unified cloud + local sync for tool schemas and your mounted folder |
| `mcpfs skill [--install]` | Print or install the bundled agent skill into local agent directories |
| `mcpfs status` | Show account URL, mount health, synced servers, and active workspaces |
| `mcpfs whoami` | Show the currently signed-in account |
| `mcpfs workspace <ls\|create\|rm>` | List, create, or remove isolated workspaces under `/Volumes/mcpfs/workspace/` |
| `mcpfs start \| stop \| restart` | Start, unmount/stop, or restart the background mount service |
| `mcpfs logout` | Unmount and sign out this device (`--all` to sign out every device) |

## Self-hosting & Docs

Want to run your own deployment on your own domain or inspect the internals?

```bash
mcpfs create-worker my-mcpfs
```

- [ARCHITECTURE.md](./ARCHITECTURE.md) — system design, request flows, Cloudflare Workers / Durable Objects / Artifacts storage layout, loopback NFSv3 mount, and security invariants
- [CONTRIBUTING.md](./CONTRIBUTING.md) — local setup, testing, Spock specs, SemGuard rules, and release workflow
