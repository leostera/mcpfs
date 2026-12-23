import type { ReleasePost } from '../types.js';

export const V0_13: ReleasePost = {
  slug: 'v0.13',
  version: '0.13.0',
  tag: 'v0.13.0',
  prevTag: 'v0.12.0',
  date: '2026-12-14',
  dateLabel: 'Dec. 14, 2026',
  title: 'Manual Git mode, replicated local MCPs, lazy tool search, and sync reliability',
  summary:
    'mcpfs 0.13.0 adds zero-mount Git-native manual mode, replicated --local MCP servers that execute directly on each machine, lazy servers/index.ts with searchTools(), re-openable OAuth links, and four major daemon and upgrade reliability fixes.',
  intro: [
    'mcpfs 0.13.0 is out. This release makes mcpfs feel native to every coding agent workflow — whether you want a plain Git repository at `/Users/Shared/mcpfs/`, local machine-specific MCP tools replicated across all your Macs, or instant tool discovery without importing every server up front.',
    'It also ships four reliability fixes caught in multi-machine dogfooding: eliminating partial-clone sync loops, isolating internal Git calls from macOS Keychain, pinning safe subprocess working directories, and passing `--allow-scripts` during npm upgrades.',
    'If you already have mcpfs installed, you can upgrade to 0.13.0 with:',
  ],
  installCmd: 'npm install -g --allow-scripts=mcpfs-cli mcpfs-cli@0.13.0 && mcpfs daemon restart',
  sections: [
    {
      id: 'manual-mode',
      heading: 'Manual Git-native mode and workspace CLI',
      blocks: [
        {
          kind: 'p',
          text: 'By default, `mcpfs` mounts `/Users/Shared/mcpfs/` in `managed` mode with automatic skill syncing so existing installations continue working unchanged. In 0.13.0, you can opt into **`manual` mode** with `mcpfs mode manual`.',
        },
        {
          kind: 'p',
          text: 'In `manual` mode, `/Users/Shared/mcpfs/` is a plain local Git repository on disk — zero virtual filesystem mount. Your generated `./servers` directory is published as an atomic read-only snapshot, and every `./workspace/<name>/<branch>` is a native Git worktree. Agents own `git pull`, `git commit`, `git push`, and `git worktree` directly, while a pre-push hook guards against leaking secrets or pushing reserved paths.',
        },
        {
          kind: 'code',
          lang: 'terminal',
          caption: 'Switch to Git-native manual mode and manage workspaces from the CLI',
          code: `$ mcpfs mode manual
$ mcpfs workspace ls
$ mcpfs workspace create billing-v2
$ mcpfs workspace checkout billing-v2 feat/invoices`,
        },
      ],
    },
    {
      id: 'local-mcps',
      heading: 'Replicated local MCP servers (--local)',
      blocks: [
        {
          kind: 'p',
          text: 'Some MCP servers only make sense locally: a local database helper, an on-device service over a `unix://` socket, a loopback `http://127.0.0.1` server, or a `stdio` CLI that needs your current working directory and local environment variables.',
        },
        {
          kind: 'p',
          text: 'With `mcpfs add --local`, mcpfs discovers the server’s tool schemas on your machine and replicates the non-secret recipe across all your devices. Every generated wrapper executes **100% locally in the caller’s process** — preserving `cwd`, environment variables, and peer identity without routing tool calls through the cloud.',
        },
        {
          kind: 'code',
          lang: 'terminal',
          caption: 'Register local stdio, socket, or loopback HTTP MCP servers',
          code: `$ mcpfs add --local moneybot http://127.0.0.1:4781/mcp
$ mcpfs add --local nvim unix:///tmp/nvim-mcp.sock
$ mcpfs add --local local-git -- npx -y @modelcontextprotocol/server-git`,
        },
      ],
    },
    {
      id: 'lazy-index',
      heading: 'Lazy servers/index.ts, folder imports, and searchTools()',
      blocks: [
        {
          kind: 'p',
          text: 'Every generated `/Users/Shared/mcpfs/` tree now includes `package.json` manifests in the root, `servers/`, and each `servers/<name>/` folder, alongside a lazy memoized **`servers/index.ts`** (re-exported from the root `index.ts`).',
        },
        {
          kind: 'p',
          text: 'Agents can inspect connected servers and search across every tool’s compacted description in constant time without eagerly loading every server module — then lazily `.load()` only the modules they actually call.',
        },
        {
          kind: 'code',
          lang: 'ts',
          caption: 'Discover tools locally and load only the server you need',
          code: `import { listServers, searchTools } from "/Users/Shared/mcpfs/servers/index.ts";

const matches = searchTools("create issue");
const linear = await matches[0].load();
return await linear.createIssue({ title: "Fix sync" });`,
        },
      ],
    },
    {
      id: 'oauth-and-reliability',
      heading: 'Re-openable OAuth links and daemon reliability fixes',
      blocks: [
        {
          kind: 'bullets',
          items: [
            '**Re-openable OAuth sign-in links & `--no-open`:** Opening an unredeemed OAuth sign-in link in the wrong browser profile no longer burns the flow; re-opening it rotates the browser nonce cleanly. Pass `mcpfs add --no-open` to print the sign-in link without launching your default browser.',
            '**Full object sync for `servers.git`:** Removed partial-clone filters from the background daemon’s server cache and added automatic self-healing on startup so stale caches recover cleanly without looping.',
            '**Isolated internal Git credentials:** Internal daemon Git fetches and pushes now clear inherited global credential helpers (`-c credential.helper=`), eliminating macOS Keychain duplicate-item errors (`-25299`).',
            '**Safe subprocess working directory:** Spawned Git commands and the macOS LaunchAgent now pin a valid working directory (`/`), preventing `getcwd` failures during cache rebuilds.',
            '**macOS root directory freshness:** Bumped the root directory modification timestamp on snapshot reloads so newly added root files (`index.ts`, `package.json`) appear immediately without stale directory caches.',
            '**`mcpfs upgrade` under npm `allowScripts`:** Detects npm’s `--allow-scripts` flag automatically and verifies `<exe> --version` after installation so skipped postinstall scripts fail loudly with the exact fix command.',
          ],
        },
      ],
    },
  ],
};
