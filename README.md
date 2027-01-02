# mcpfs

> self-hostable mcpfs for all your agents

Use `mcpfs` to give your agents `mcpfs` tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.

Mount 895 verified remote MCP servers and OAuth 2.0 / API-key REST connectors as typed TypeScript files under `/Users/Shared/mcpfs/` for local coding agents — or plug one personal MCP URL (`https://<username>.mcpfs.xyz/mcp`) with **Cloud Code Mode (`run_code`)** into hosted and cloud agents.

## Quickstart

Install `mcpfs` globally so it stays on your `$PATH` (via npm or crates.io), then run `mcpfs setup`:

```bash
npm install -g mcpfs-cli
mcpfs setup
```

Or install the native binary directly from crates.io:

```bash
cargo install mcpfs
mcpfs setup
```

During setup:
1. Enter your email and confirm via the 1-click link or 6-digit code.
2. Claim your username (`https://<username>.mcpfs.xyz`) on first sign-in.
3. `mcpfs` installs its bundled agent skill (`mcpfs skill --install`), mounts `/Users/Shared/mcpfs/`, **auto-detects existing `mcp.json` / MCP client configs** so you can pick which remote MCP servers to migrate and re-auth, and opens **`https://<username>.mcpfs.xyz/mcp_servers`** so you can connect any of **895 live-verified remote MCP servers** or **OAuth 2.0 & API-key REST connectors** in one click.

### Migrate existing MCP configs

Already using MCP servers in **Claude Code, Claude Desktop, Cursor, Codex, VS Code, Windsurf, Pi, or OpenCode**? `mcpfs setup` auto-detects them during onboarding, or you can run `mcpfs migrate` anytime to discover existing configs, select which remote MCP servers to move into `mcpfs`, and re-authenticate them cleanly in the cloud:

```bash
mcpfs migrate
```

You can also connect any MCP server directly from your terminal:

```bash
mcpfs add linear https://mcp.linear.app/mcp
```

Then any local coding agent executes typed modules from `/Users/Shared/mcpfs/servers/` via `codemode` — filtering and composing in code instead of flooding context with raw tool schemas or payloads:

```ts
import linear from "/Users/Shared/mcpfs/servers/linear/index.ts";

const urgent = (await linear.listIssues({ team: "ENG" }))
  .filter((issue) => issue.priority <= 2);

return urgent.slice(0, 5);
```

## 895 Verified MCP Servers & REST Connectors

- **Curated MCP catalog:** Browse `/mcp_servers` by provider or category. For [web search and research](docs/web-search.md), look under **AI, Search & Data**. Adding a catalog entry does not connect an account or grant access to its tools.
- **OAuth 2.0 & API-Key REST Connectors:** Connect [first-party Google services](docs/google-first-party.md) through named tools and per-service consent. Read presets never expose a generic `request` tool; write actions require a separate preset. Other REST connectors, including Spotify, Strava and custom APIs, retain the host-allowlisted `request` tool.

## Cloud Code Mode (`run_code`) on `POST /mcp`

Hosted and mobile agents (Cloudflare Managed Agents, Claude Managed Agents, Grokbot, Claude Desktop/iOS, ChatGPT) connect one personal MCP URL over OAuth 2.1:

- **URL:** `https://<username>.mcpfs.xyz/mcp`
- **Tool discovery & execution (4):** `search_tools`, `describe_tool`, `call_tool`, and **`run_code`** — executes multi-tool JS scripts (`mcpfs.<server>.<tool>(args)`) inside an isolated zero-egress cloud sandbox with full `act_…` audit logging.
- **Account tools (7):** `list_mcp_servers`, `add_mcp_server`, `remove_mcp_server`, `sync_mcp_servers`, `list_workspaces`, `create_workspace`, `audit_log`.
- **Native skills tools (6):** `mcpfs_skills_list`, `mcpfs_skills_read`, `mcpfs_skills_history`, `mcpfs_skills_write`, `mcpfs_skills_delete`, `mcpfs_skills_import` — full skills CRUD/history/import for tool-only and hosted clients.
- **Native workspace tools (10):** `mcpfs_workspaces_list`, `mcpfs_workspaces_create`, `mcpfs_workspaces_delete`, `mcpfs_workspaces_tree`, `mcpfs_workspaces_read`, `mcpfs_workspaces_history`, `mcpfs_workspaces_write`, `mcpfs_workspaces_delete_file`, `mcpfs_workspaces_import`, `mcpfs_workspaces_export` — workspace lifecycle, branch-aware file CRUD/history, import, and explicit temporary Git credential export (`list`/`create` omit Git credentials).
  - *Scoping, secret scanning, and concurrency:* reads/lists honor `allowedSkills` (authorized by repository path) and `allowedWorkspaces`; mutations and credential export require an unscoped session. File writes are Git-committed and secret-scanned with optional `ifMatch` / `ifNoneMatch: "*"` preconditions. File deletes accept optional `ifMatch` for conditional single-file deletion (directory paths ending in `/` are incompatible with `ifMatch` and delete recursively only when `ifMatch` is omitted).
- **MCP Resources, Final `SEP-2640` Skills (`io.modelcontextprotocol/skills`), & MCP Filesystems (`io.modelcontextprotocol/resource-operations`):** exposes `file:///skills/...` and `file:///workspaces/<name>/...` over `resources/list`, `resources/read`, `resources/templates/list`, `resources/directory/read`, `resources/stat`, conditional `resources/write` (`ifMatch` / `ifNoneMatch: "*"`), and `resources/delete` (Git-backed with ETag concurrency + secret scanning), plus `skills/list` and `skills/get` with verbatim YAML frontmatter and SHA-256 manifests.

```js
// Executed inside run_code on POST /mcp
const issues = await mcpfs.linear.listIssues({ team: "ENG" });
const urgent = issues.filter((i) => i.priority <= 2);
await mcpfs.gmail.sendMessage({
  to: "eng@example.com",
  subject: `${urgent.length} urgent issues`,
  body: urgent.map((i) => `- ${i.identifier}: ${i.title}`).join("\n"),
});
return { count: urgent.length };
```

## Web Dashboard (`https://<username>.mcpfs.xyz`)

- **`/mcp_servers`** — 895 verified remote MCP servers (paginated search, categories, multi-account) and OAuth 2.0 / API-key REST connectors.
- **`/agents` & `/agents/new`** — 4-step wizard to create scoped cloud agents for **Cloudflare**, **Claude**, and **OpenAI / Codex**. Connect provider keys once in **Settings → Providers** (encrypted in your account vault, never pasted per agent).
- **`/skills`** — browse and edit shared `SKILL.md` guides and scripts synced across every machine.
- **`/workspaces` & `/w/<name>`** — scalable workspaces table (name, last commit, file count) and a full-bleed embedded **Monaco IDE** (nested folder tree, multi-tab editing, `⌘P` Quick Open, `⌘S` save with secret scanning, Markdown preview, and commit history).
- **`/devices`** — monitor mounted devices, click any device to drill into its activity, or revoke access in one click.
- **`/activity` & `/activity/act_<base62>`** — searchable metadata-only call log (`device:…`, `server:…`, `tool:…`, `status:error`) with a compact per-call detail view.
- **`/settings`** — manage account-level AI providers (**Settings → Providers**) and revoke other web sessions.

## What lives in `/Users/Shared/mcpfs/`

```text
/Users/Shared/mcpfs/
├── servers/                 # read-only typed TypeScript modules for your connected MCP servers & REST connectors
│   ├── linear/
│   │   ├── index.ts
│   │   ├── listIssues.ts
│   │   └── createIssue.ts
│   └── gmail/
│       └── index.ts
├── skills/                  # read-write reusable scripts and SKILL.md synced everywhere
│   └── triage-urgent/
│       ├── SKILL.md
│       └── run.ts
└── workspace/               # every subfolder is its own isolated Git repository (also editable at /w/<name>)
    ├── eng-sprint-42/
    └── incident-881/
```

- **`servers/` (read-only):** Typed `.ts` modules compiled from each connected MCP server and REST connector. Every upstream tool change lands as a Git diff you can inspect and pin by commit SHA.
- **`skills/` (read-write):** Reusable helper scripts and `SKILL.md` guides synced across every machine and sandbox.
- **`workspace/<name>/` (isolated per-task repos):** Every folder you `mkdir` becomes its own isolated Git repository with independent history, editable both locally and in the embedded Monaco IDE at `/w/<name>`. On Linux, CI, or sandboxes without a mount, plain `git clone` gives you the same files.

## Your tools on disk, your secrets in the cloud

- **Encrypted in the cloud:** Upstream OAuth tokens, REST connector credentials, and AI provider keys stay encrypted in the cloud with automatic token refresh — never in local config files, env vars, or Git.
- **Zero-egress sandboxes & host allowlists:** Cloud Code Mode (`run_code`) runs with zero outbound internet access, REST connectors enforce strict host allowlists, and runtime redaction scrubs accidental secrets from responses and errors.
- **Device token in macOS Keychain:** Local device credentials stay in macOS Keychain — never plaintext on disk.
- **Secret-scanned saves & commits:** Edits in `skills/`, `workspace/`, and the `/w/<name>` IDE are scanned for leaked keys before saving or syncing.
- **Searchable activity & 1-click revocation:** Filter `act_…` activity logs by `device:`, `server:`, `tool:`, or `status:error` on **`/activity`**, drill in from **`/devices`**, and revoke devices or other web sessions immediately on **`/devices`** and **`/settings`**.
- **No secrets in shell history:** `mcpfs add` supports automatic OAuth browser sign-in with polling, hidden prompts, `--header`, 1Password `op://` references, and `--cf-access`.

## CLI reference

| Command | What it does |
| --- | --- |
| `npm install -g mcpfs-cli` / `cargo install mcpfs` | Install the `mcpfs` CLI globally so it stays on `$PATH` |
| `mcpfs setup` | Sign in by email (link or 6-digit code), install the bundled skill, mount `/Users/Shared/mcpfs/`, auto-detect existing MCP configs to migrate, and open `/mcp_servers` |
| `mcpfs migrate` | Discover existing `mcp.json` / MCP client configs (Claude Code, Claude Desktop, Cursor, Codex, VS Code, Windsurf, Pi, OpenCode) and migrate selected remote MCP servers into `mcpfs` |
| `mcpfs create-worker [dir]` | Scaffold a ready-to-deploy self-hosted deployment on your own domain |
| `mcpfs add <name> <url>` | Connect an MCP server (OAuth auto-open/poll, `--header`, `op://`, `--cf-access`) |
| `mcpfs rm <name>` | Disconnect an MCP server and delete its stored credentials |
| `mcpfs ls` | List connected MCP servers and sync status |
| `mcpfs sync` | Unified cloud + local sync for tool schemas and your mounted folder |
| `mcpfs skill --install` | Print or install the bundled agent skill into local agent directories |
| `mcpfs status` | Show account URL, mount health, synced servers, and active workspaces |
| `mcpfs whoami` | Show the currently signed-in account |
| `mcpfs workspace <ls\|create\|rm>` | List, create, or remove isolated workspaces under `/Users/Shared/mcpfs/workspace/` |
| `mcpfs daemon start\|stop\|restart\|status\|logs` | Start, unmount/stop, restart, inspect, or stream logs for the background mount service (shorthands: `mcpfs start\|stop\|restart`) |
| `mcpfs logout` | Unmount and sign out this device (`--all` to sign out every device) |

## Self-hosting & Docs

Run your own `mcpfs` deployment on your own Cloudflare account and domain:

```bash
mcpfs create-worker my-mcpfs
```

- [ARCHITECTURE.md](./ARCHITECTURE.md) — system design, Hono + Zod v4 + React SPA, R2 logo CDN, Cloudflare Dynamic Workers (`env.LOADER`) for Cloud Code Mode, `McpfsAccount` SQLite schema, REST connectors, loopback NFSv3 mount, Spock Z3 proofs, and SemGuard rules
- [CONTRIBUTING.md](./CONTRIBUTING.md) — local setup, testing, Spock specs, SemGuard rules, and `MAJOR.MINOR.0` zero-secret OIDC release workflow
- [docs/macos-codesigning.md](./docs/macos-codesigning.md) — why locally built macOS binaries re-prompt for Keychain access, and how `scripts/sign-macos.sh` gives `mcpfs` a stable code-signing identity
