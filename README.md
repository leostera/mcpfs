# mcpfs

**Use every MCP server as plain TypeScript files on `/Volumes/mcpfs/` — zero schema bloat, zero secrets on your machine.**

`mcpfs` implements Anthropic's [Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp) pattern as a hosted service on **Cloudflare Artifacts**, **Workers**, and **Durable Objects**.

Instead of stuffing 50,000+ tokens of MCP tool definitions into every agent prompt — and copying OAuth tokens and API keys across laptops, containers, and sandboxes — you register each MCP server once on Cloudflare and mount your account at `/Volumes/mcpfs/`.

## Quickstart

```bash
npm i -g mcpfs-cli
mcpfs login https://mcpfs.yourdomain.com
mcpfs add linear https://mcp.linear.app/mcp
```

Now any coding agent (Pi, Claude Code, Codex, Cursor, or a Cloudflare Sandbox) can discover tools with `ls` / `cat` and call them in plain TypeScript:

```ts
import linear from "/Volumes/mcpfs/servers/linear";

const urgent = (await linear.listIssues({ team: "ENG" }))
  .filter((issue) => issue.priority <= 2);

console.log(urgent.slice(0, 5));
```

No MCP client config in your agent. No intermediate 10,000-row payloads flooding context. No Linear API key on your laptop.

## What lives in `/Volumes/mcpfs/`

```text
/Volumes/mcpfs/
├── client.ts                # zero-secret RPC client (talks to mcpfsd or Cloudflare Worker)
├── servers/                 # read-only Artifacts repo: compiled TS bindings for your MCP servers
│   ├── linear/
│   │   ├── listIssues.ts    # typed input/output interfaces + export async function
│   │   └── index.ts         # named + default exports
│   └── cfdocs/
│       └── index.ts
├── skills/                  # read-write Artifacts repo: agent-authored reusable scripts + SKILL.md
└── workspace/
    ├── q4-leads/            # its own Artifacts repo (just mkdir to create a new one)
    └── incident-42/         # isolated quota, independent Git history, instant repo.fork()
```

Every top-level folder maps directly to **Cloudflare Artifacts** Git repositories:

- **`servers/` (read-only):** `mcpfs add` discovers an MCP server's tools, compiles typed `.ts` modules from their JSON Schemas, and commits them to your `servers` repo. Every upstream schema change is a reviewable `git diff` and pinnable by commit SHA.
- **`skills/` (read-write):** When an agent writes a reusable helper script + `SKILL.md` on top of `../servers/`, `mcpfsd` commits and syncs it to your `skills` repo across all your machines and sandboxes.
- **`workspace/<folder>/` (infinite isolated workspaces):** Each subfolder under `workspace/` is its own Cloudflare Artifacts repository. Run `mkdir /Volumes/mcpfs/workspace/my-task` to get a fresh Git-backed workspace with its own storage quota and instant `repo.fork()` hand-off to sub-agents or Cloudflare Sandboxes.

## Security: Schemas for agents, secrets for humans

Inspired by [Varlock](https://github.com/dmno-dev/varlock), `mcpfs` separates tool discovery from credential custody:

- **Upstream secrets never leave Cloudflare.** OAuth tokens and API keys for Linear, Sentry, GitHub, etc. are stored AES-GCM encrypted inside your per-account `AccountDO` Durable Object — never in Git and never on your laptop.
- **Single revocation point.** All tool executions route through your Cloudflare Worker (`/api/rpc`). Revoking a laptop (`DELETE /api/sessions/:deviceId`) or removing a server (`mcpfs rm linear`) takes effect immediately everywhere.
- **Zero plaintext device token on disk.** On macOS, `mcpfsd` stores your device session token in macOS Keychain (`dev.leostera.mcpfs`). Scripts importing `/Volumes/mcpfs/client.ts` call `mcpfsd` over a `0600` Unix domain socket and never see the token.
- **Runtime secret redaction.** `AccountDO` scrubs registered secret values (≥ 12 characters, avoiding short-string collisions) from upstream MCP responses and errors before returning to the agent.
- **Pre-commit leak scanning.** Before `mcpfsd` commits writes in `skills/` or `workspace/*` to Artifacts, it scans diffs for leaked keys/tokens and blocks the commit if a secret is present.
- **No secrets in shell history.** `mcpfs add` accepts credentials via hidden TTY prompt, stdin, or 1Password `op://` references.

## Works with or without a mount

- **macOS (native volume):** `mcpfsd` mounts `/Volumes/mcpfs/` over loopback NFSv3 with zero `sudo` kernel extensions and zero macFUSE.
- **CI, Docker, Cloudflare Sandboxes:** Plain `git clone` your Artifacts repo and set `MCPFS_URL` + a scoped `MCPFS_TOKEN` — `client.ts` automatically routes straight to your Worker's `/api/rpc`.

## Commands

| Command | What it does |
| --- | --- |
| `mcpfs login <worker-url>` | Authenticate, store device token in Keychain, start `mcpfsd` on `/Volumes/mcpfs/` |
| `mcpfs add <name> <mcp-url>` | Register an MCP server on Cloudflare and compile `/Volumes/mcpfs/servers/<name>/` |
| `mcpfs ls` | List registered MCP servers and sync status |
| `mcpfs sync` | Force re-discovery and re-compilation of `servers/` |
| `mcpfs rm <name>` | Remove an MCP server and delete its encrypted credentials |
| `mcpfs status` | Show daemon health, mounted commit SHAs, and active workspaces |
| `mcpfs logout` | Revoke this device session and remove Keychain credentials |

## Docs

- [ARCHITECTURE.md](./ARCHITECTURE.md) — system design, request flows, storage layout, and invariants
- [CONTRIBUTING.md](./CONTRIBUTING.md) — local setup, testing, Spock specs, SemGuard, and release workflow
