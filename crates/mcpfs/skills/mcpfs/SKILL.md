---
name: mcpfs
description: Discover and call connected MCP tools as local TypeScript modules under /Users/Shared/mcpfs/, save reusable skills, and store working files in isolated workspaces. Use whenever a task involves external tools, APIs, or services mounted in mcpfs.
---

# mcpfs

`mcpfs` mounts your connected MCP servers, reusable skills, and task workspaces
as ordinary local files under `/Users/Shared/mcpfs/`.

## Directory layout

```text
/Users/Shared/mcpfs/
├── client.ts                  # shared typed RPC helper
├── servers/                   # read-only generated TypeScript tool modules
│   ├── index.ts               # lazy memoized getters for every server (O(1) import)
│   └── <server>/
│       ├── index.ts           # default export with every tool on <server>
│       └── <tool>.ts          # typed inputs, outputs, and docstring for one tool
├── skills/                    # read-write folder for reusable scripts and SKILL.md files
└── workspace/                 # Git-native workspaces per task (branch worktrees)
    └── <task>/
        ├── main/              # default Git checkout (commit & push explicitly)
        └── <branch>/          # optional sibling worktree (`git worktree add ../<branch>`)
```

If `/Users/Shared/mcpfs` is not present, check `mcpfs status` or ask the user to
install the CLI globally (`npm install -g mcpfs-cli` or `cargo install mcpfs`)
and run `mcpfs setup`.

## Workflow

### 1. Discover connected servers and tools on demand

List only what you need instead of loading every schema into context:

```sh
ls /Users/Shared/mcpfs/servers
ls /Users/Shared/mcpfs/servers/<server>
```

### 2. Inspect a tool's exact TypeScript types before calling it

Read the specific tool file to see its parameter and return types:

```sh
cat /Users/Shared/mcpfs/servers/<server>/<tool>.ts
```

### 3. Call tools via `codemode` and filter in code

Use your `codemode` code-execution tool to import modules directly from
`/Users/Shared/mcpfs/servers/<server>/index.ts` and do loops, pagination, aggregation,
and filtering inside code so raw API payloads do not bloat your context:

```ts
// Either import the lazy root index (browse/search tools with descriptions, load on demand):
const { default: mcp, listServers, searchTools } = await import("/Users/Shared/mcpfs/servers/index.ts");
const matches = searchTools("issue");   // instant local search across all servers & descriptions
const srv = await mcp.<server>;         // lazily imports only <server>

// Or import a single server directly:
import srv from "/Users/Shared/mcpfs/servers/<server>/index.ts";

const items = await srv.<tool>({ /* typed arguments */ });
const summary = items.filter((item) => item.active).slice(0, 10);
return summary;
```

Prefer returning compact JSON or short summaries rather than dumping raw records.
For multi-step workflows, save reusable helper scripts in `/Users/Shared/mcpfs/workspace/<task>/`
or `/Users/Shared/mcpfs/skills/` and import them from `codemode`.

### 4. Save reusable skills and helper scripts

Store scripts or `SKILL.md` guides you want to reuse across sessions in
`/Users/Shared/mcpfs/skills/`.
- In **managed** mode (default), changes in `skills/` sync automatically.
- In **manual** mode (`mcpfs mode manual`), `/Users/Shared/mcpfs/` itself is a real Git
  repository (with read-only `./servers` and separate `./workspace/*` repos excluded via
  `.git/info/exclude`). Manage commits, pulls, rebases, and pushes directly with `git`.

Never write API keys, tokens, private keys, or credentials into `/Users/Shared/mcpfs/skills/`
or `/Users/Shared/mcpfs/workspace/` — secret scanning blocks commits that contain them.

### 5. Use isolated Git-native workspaces for task outputs

Create a fresh workspace with the CLI (works in both `managed` and `manual` modes):

```sh
mcpfs workspace create <task>
cd /Users/Shared/mcpfs/workspace/<task>/main
```

Workspaces are real Git repositories (never auto-committed). Commit and push
explicitly when your changes are ready (`git add`, `git commit`, `git push`).
For parallel agents or feature branches, add sibling worktrees beside `main`:

```sh
git worktree add -b feat-1 ../feat-1
# now accessible at /Users/Shared/mcpfs/workspace/<task>/feat-1
```

List local branches/status with `mcpfs workspace ls`, fetch remote refs with
`mcpfs workspace sync`, and remove clean workspaces with `mcpfs workspace rm <task>`
(refuses if local worktrees have uncommitted changes or unpushed commits unless `--force`).

A `pre-push` hook automatically blocks pushing commits that contain leaked
secrets or escaping symlinks. Use lowercase letters, digits, underscores, and
hyphens for workspace names.

## CLI reference

Install globally with `npm install -g mcpfs-cli` or `cargo install mcpfs`.

```text
mcpfs setup --email <email> --username <name>                  Non-interactive setup (1-click email link)
mcpfs setup --email <email> --send-code / --code <CODE>        Headless fallback (remote machine)
mcpfs setup [--email <email>] [--mountpoint <dir>]    Sign in and mount /Users/Shared/mcpfs
mcpfs mode [managed|manual]                           Show or switch mount mode
mcpfs migrate [--dry-run] [--yes] [--from <path>]     Import MCP servers from editor configs
mcpfs add <name> <url> [--auth] [--header] [--no-open] Connect an MCP server
mcpfs add --local <name> -- <cmd> [args...]           Add a replicated local stdio MCP
mcpfs add --local <name> unix://<sock> | http://127.0.0.1:<port>/mcp  Add a replicated local socket/HTTP MCP
mcpfs ls                                              List connected MCP servers
mcpfs rm <name>                                       Disconnect an MCP server
mcpfs sync                                            Sync servers and update /Users/Shared/mcpfs
mcpfs status                                          Show mount, mode, account, and workspaces
mcpfs workspace ls | create | rm | sync               Manage Git-native workspaces
mcpfs skill [--install]                               Print or install this agent skill
mcpfs upgrade [--check] [--version <ver>]             Upgrade mcpfs CLI to the latest release
mcpfs uninstall [--yes] [--keep-skills] [--all]       Unmount and remove local service, config & cache
```

If a newly added server is missing or a tool signature changed, run `mcpfs sync`.
If a server requires sign-in, follow the sign-in link shown by `mcpfs ls` or
`mcpfs add`.
