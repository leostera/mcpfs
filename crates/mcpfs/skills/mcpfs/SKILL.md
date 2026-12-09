---
name: mcpfs
description: Discover and call connected MCP tools as local TypeScript modules under /Volumes/mcpfs/, save reusable skills, and store working files in isolated workspaces. Use whenever a task involves external tools, APIs, or services mounted in mcpfs.
---

# mcpfs

`mcpfs` mounts your connected MCP servers, reusable skills, and task workspaces
as ordinary local files under `/Volumes/mcpfs/`.

## Directory layout

```text
/Volumes/mcpfs/
├── client.ts                  # shared typed RPC helper
├── servers/                   # read-only generated TypeScript tool modules
│   └── <server>/
│       ├── index.ts           # default export with every tool on <server>
│       └── <tool>.ts          # typed inputs, outputs, and docstring for one tool
├── skills/                    # read-write folder for reusable scripts and SKILL.md files
└── workspace/                 # read-write isolated folders per task
    └── <task>/
```

If `/Volumes/mcpfs` is not present, check `mcpfs status` or ask the user to
install the CLI globally (`npm install -g mcpfs-cli` or `cargo install mcpfs`)
and run `mcpfs setup`.

## Workflow

### 1. Discover connected servers and tools on demand

List only what you need instead of loading every schema into context:

```sh
ls /Volumes/mcpfs/servers
ls /Volumes/mcpfs/servers/<server>
```

### 2. Inspect a tool's exact TypeScript types before calling it

Read the specific tool file to see its parameter and return types:

```sh
cat /Volumes/mcpfs/servers/<server>/<tool>.ts
```

### 3. Call tools via `codemode` and filter in code

Use your `codemode` code-execution tool to import modules directly from
`/Volumes/mcpfs/servers/<server>/index.ts` and do loops, pagination, aggregation,
and filtering inside code so raw API payloads do not bloat your context:

```ts
import srv from "/Volumes/mcpfs/servers/<server>/index.ts";

const items = await srv.<tool>({ /* typed arguments */ });
const summary = items.filter((item) => item.active).slice(0, 10);
return summary;
```

Prefer returning compact JSON or short summaries rather than dumping raw records.
For multi-step workflows, save reusable helper scripts in `/Volumes/mcpfs/workspace/<task>/`
or `/Volumes/mcpfs/skills/` and import them from `codemode`.

### 4. Save reusable skills and helper scripts

Store scripts or `SKILL.md` guides you want to reuse across sessions in
`/Volumes/mcpfs/skills/`. Changes in `skills/` sync automatically.

Never write API keys, tokens, private keys, or credentials into `/Volumes/mcpfs/skills/`
or `/Volumes/mcpfs/workspace/` — secret scanning blocks commits that contain them.

### 5. Use isolated workspaces for task outputs

Create a fresh workspace directory with plain `mkdir`:

```sh
mkdir /Volumes/mcpfs/workspace/<task>
```

Write intermediate JSON dumps, reports, generated code, or scratch scripts inside
`/Volumes/mcpfs/workspace/<task>/`. Use lowercase letters, digits, underscores,
and hyphens for workspace names.

## CLI reference

Install globally with `npm install -g mcpfs-cli` or `cargo install mcpfs`.

```text
mcpfs setup --email <email> --send-code               Step 1: send sign-in code (non-interactive)
mcpfs setup --email <email> --code <CODE>             Step 2: finish sign-in & mount (non-interactive)
mcpfs setup [--email <email>] [--mountpoint <dir>]    Sign in and mount /Volumes/mcpfs
mcpfs migrate [--dry-run] [--yes] [--from <path>]     Import MCP servers from editor configs
mcpfs add <name> <url> [--auth] [--header]            Connect an MCP server
mcpfs ls                                              List connected MCP servers
mcpfs rm <name>                                       Disconnect an MCP server
mcpfs sync                                            Sync servers and update /Volumes/mcpfs
mcpfs status                                          Show mount, account, and workspaces
mcpfs workspace ls | create | rm                      Manage workspaces
mcpfs skill [--install]                               Print or install this agent skill
mcpfs uninstall [--yes] [--keep-skills] [--all]       Unmount and remove local service, config & cache
```

If a newly added server is missing or a tool signature changed, run `mcpfs sync`.
If a server requires sign-in, follow the sign-in link shown by `mcpfs ls` or
`mcpfs add`.
