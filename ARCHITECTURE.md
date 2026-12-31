# Architecture

`mcpfs` (`0.16.0`) splits MCP integration into two planes on Cloudflare:

1. **The Git Plane (Cloudflare Artifacts):** Compiled, versioned TypeScript bindings (`servers/`), reusable agent scripts (`skills/`), and per-task workspaces (`workspace/<name>/`). Zero secrets ever enter Git.
2. **The Control & Execution Plane (Cloudflare Worker + sharded `Account` & `Identity` Durable Objects + Dynamic Workers + R2 CDN):** Zero global singletons. Serves the Hono + Zod v4 API and React SPA (Vite + Workers Static Assets), holds AES-GCM encrypted credentials for MCP servers, REST connectors, and AI providers, executes Cloud Code Mode (`run_code`) inside zero-egress Dynamic Workers, and logs metadata-only `act_<base62>` activity records.

## High-Level Topology

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Developer Mac / Sandbox                                                 │
│                                                                         │
│   Local coding agent (codemode)                                         │
│     import linear from "/Users/Shared/mcpfs/servers/linear/index.ts"         │
│          │                                                              │
│          ▼                                                              │
│   /Users/Shared/mcpfs/client.ts   (zero tokens, zero secrets)                │
│          │  HTTP over Unix socket (~/.config/mcpfs/mcpfsd.sock 0600)    │
│          ▼                                                              │
│   mcpfsd (Rust daemon + loopback NFSv3 server on /Users/Shared/mcpfs/)       │
│     ├─ reads device token from macOS Keychain (dev.leostera.mcpfs)      │
│     ├─ pulls u-<user>-servers  ──► /Users/Shared/mcpfs/servers/   (RO)       │
│     ├─ syncs u-<user>-skills   ──► /Users/Shared/mcpfs/skills/    (RW)       │
│     └─ syncs u-<user>-ws-<n>   ──► /Users/Shared/mcpfs/workspace/<n> (RW)    │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ HTTPS  Authorization: Bearer mcpfs_dev_...
                                │ (or OAuth 2.1 on POST /mcp for cloud agents)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Cloudflare Edge — Worker (Hono + Zod v4 + Workers Static Assets)        │
│                                                                         │
│   ├─ React SPA (Vite, Workers Static Assets, htmlHandling: none)        │
│   │    /mcp_servers, /agents, /agents/new, /skills, /workspaces,        │
│   │    /w/:name (Monaco IDE), /devices, /activity, /activity/:id,       │
│   │    /settings, /auth/login                                           │
│   ├─ R2 Logo CDN (binding: CDN -> bucket "mcpfs-cdn" + Cache API)       │
│   │    895 verified MCP servers; logos on R2, others badge-rendered     │
│   ├─ Identity (SQLite + durability, 1 per email — zero singleton)       │
│   │    email -> username link, passwordless OTP/link challenges         │
│   ├─ Stateless OAuth 2.1 DCR (AES-GCM sealed client_id, 0 DOs)          │
│   ├─ Cloud Code Mode Runner (env.LOADER — Cloudflare Dynamic Workers)   │
│   │    ephemeral isolate ID, globalOutbound: null, McpfsToolBridge RPC  │
│   └─ Routes O(1) to Account(username) via verified device/session       │
│                               │                                         │
│                               ▼                                         │
│   Account (SQLite + durability, 1 per username)                         │
│     ├─ Verifies SHA-256(device token) / HttpOnly cookie + CSRF / OAuth  │
│     ├─ AES-GCM vault (MCPFS_MASTER_KEY): servers, REST connectors,      │
│     │    AI providers (Cloudflare, Claude, OpenAI / Codex)              │
│     ├─ Serialized durable syncServers() -> Cloudflare Artifacts         │
│     ├─ Executes remote MCP tools/call & host-allowlisted REST calls     │
│     ├─ Scrubs registered secrets (>= 12 chars) on responses & errors    │
│     └─ Writes metadata-only act_<base62> entries to call_log            │
│                               │                                         │
│                               ▼                                         │
│   Cloudflare Artifacts Namespace ("mcpfs")                              │
│     ├─ u-<userSlug>-servers    (RO for clients; written by McpfsAccount)│
│     ├─ u-<userSlug>-skills     (RW; also editable via /skills API)      │
│     └─ u-<userSlug>-ws-<name>  (RW; 1 repo per workspace + /w/:name IDE)│
└─────────────────────────────────────────────────────────────────────────┘
```

## Web App & API Stack

- **HTTP Router (`packages/mcpfs-server/src/index.ts`, `src/routes/*`):** Built with **Hono** and **Zod v4** request/response parsing (`parse, don't validate`) at every boundary.
- **React SPA (`packages/mcpfs-server/web/`):** Built with Vite and served through Cloudflare **Workers Static Assets** (`htmlHandling: "none"`, `notFoundHandling: "none"`). Authenticated routes live under `https://<username>.mcpfs.xyz`:
  - `/mcp_servers` — paginated 895 live-verified MCP server catalog (instant search, categories, multi-account) + OAuth 2.0 & API-key REST connectors
  - `/agents` & `/agents/new` — cloud agent inventory and 4-step wizard creating scoped MCP sessions backed by account-level providers
  - `/skills` — flat file tree & editor for `u-<user>-skills` with pre-write secret scanning
  - `/workspaces` & `/w/:name` — scalable workspaces table (name, last commit, file count) and full-bleed embedded **Monaco IDE** (nested folder tree, multi-tab editing, `⌘P` Quick Open, `⌘S` secret-scanned save, Markdown preview, commit history)
  - `/devices` — active device sessions with direct links to filtered `/activity?q=device:...` and 1-click revocation
  - `/activity` & `/activity/:id` — searchable `act_<base62>` metadata-only call log (`device:`, `server:`, `tool:`, `status:error`) and compact detail page
  - `/settings` — **Settings → Providers** (encrypted Cloudflare, Claude, and OpenAI / Codex keys) and `POST /api/sessions/revoke-others`
- **R2 Logo CDN (`src/routes/cdn.ts`):** Published MCP server and REST connector logos are served from the `mcpfs-cdn` R2 bucket (`env.CDN`) fronted by the Cloudflare Workers Cache API. Catalog rows without a published asset set `logoUrl: ""` and render their synthesized badge until the logo is uploaded.
- **Hibernatable WebSockets Event Stream (`GET /api/events`, `src/routes/events.ts`, `src/account/mcp/ws-events-hub.ts`, `web/events-client.ts`):** Authenticated via device Bearer token or same-origin web cookie (CSWSH-guarded), accepted on `McpfsAccount` via Durable Object Hibernation API (`WebSocketRequestResponsePair("ping", "pong")` auto-response with zero idle billing). Broadcasts metadata-only `resource.changed`, `workspace.changed`, `server.changed`, `agent.changed`, `session.changed`, and `activity.recorded` events (filtered by subscribed topics and scoped `allowedServers`), drives live SPA SWR invalidation, and closes revoked session sockets immediately (`4401`).

## McpfsAccount SQLite Schema

Each user has an isolated `McpfsAccount` with SQLite storage managed in `packages/mcpfs-server/src/account/store.ts`:

| Table | Purpose |
| --- | --- |
| `account_meta` | Username, email, monotonic `configVersion`, account settings |
| `servers` | Connected remote MCP servers **and** REST connectors (`kind`, URL/connector template config, AES-GCM encrypted headers/OAuth client secrets/tokens, `oauth_generation` guard) |
| `tool_catalog` | Cached tool schemas per connected server/connector for fast `search_tools`, `describe_tool`, and `run_code` binding generation |
| `providers` | Account-level AI provider credentials (`cloudflare`, `claude`, `openai`), AES-GCM encrypted at rest |
| `agents` | Managed cloud agent configs, provider references, and server allowlists (`allowed_servers`) |
| `device_sessions` | `SHA-256(token)` hashes, device name, optional `allowed_servers` scope, last-used metadata, revocation state |
| `web_handoffs` | Single-use browser session handoff tokens |
| `oauth_auth_codes` | MCP OAuth 2.1 authorization codes (PKCE) for remote clients connecting to `POST /mcp` |
| `oauth_flows` / `pending_oauth_servers` | CSRF-bound upstream OAuth state and generation-guarded refresh handshakes |
| `workspaces` | Provisioned per-task workspace repo metadata (`u-<user>-ws-<name>`) |
| `call_log` | Enriched metadata-only `act_<base62>` call audit rows (server, tool, device/agent, status, duration, error class — **strictly zero request/response payload columns**) |
| `sync_state` | Durable sync cursor and latest Artifacts projection commit SHA |

## Core Flows

### 1. Passwordless Email Setup & Bootstrap (`npx mcpfs-cli setup`)

1. The CLI initiates email sign-in via `Identity.getByName(email)` (`EMAIL` Send Email binding sends a 1-click magic link and 6-digit OTP).
2. On first sign-in, `Identity(email)` records `pending_username` write-ahead, calls atomic CAS `Account.getByName(username).ownership({ type: "claim", email })` (using DO ID uniqueness as the global username lock), and binds `email -> username`, establishing `https://<username>.mcpfs.xyz`.
3. `Account(username)` creates a device session and returns:
   ```text
   mcpfs_dev_<base64url(userId)>.<32-random-bytes-base64url>
   ```
   Only `SHA-256(token)` is stored in SQLite. The prefix enables O(1) Durable Object routing without a central lookup database while verification remains strictly unforgeable inside `Account`.
4. The CLI stores the token in **macOS Keychain** (`dev.leostera.mcpfs`), installs the bundled agent skill (`mcpfs skill --install`), and starts `mcpfsd` (`mcpfs daemon start|stop|restart|status|logs`).
5. `mcpfsd` calls `GET /api/bootstrap`, receives short-lived repo-scoped Artifacts Git tokens, and mounts `/Users/Shared/mcpfs/` over a local loopback NFSv3 server (`nfsserve`).

### 2. Remote MCP Servers & OAuth 2.0 / API-Key REST Connectors

- **Remote MCP servers (`src/mcp-client.ts`, `src/account/discover.ts`):** `McpfsAccount` encrypts auth headers/OAuth tokens with AES-GCM, connects (`initialize` + `tools/list`, with manual redirect validation to block SSRF/credential leaks), updates `tool_catalog`, and projects typed TypeScript modules via `src/projection/projector.ts` into `u-<user>-servers`.
- **REST Connectors (`src/connectors/*`):** Bridges non-MCP services (`gmail`, `google-calendar`, `google-drive`, `spotify`, `strava`, `github-rest`, `discord`, `slack`, `hetzner`, `wise`, plus custom OAuth 2.0 / Bearer / API-key REST definitions) directly into the same typed MCP tool surface plus a bounded `request` escape hatch.
  - Enforces strict per-connector **host allowlisting** (`src/connectors/http.ts`) and manual redirect guards so upstream redirects can never exfiltrate credentials to unapproved hosts.
  - Refreshes OAuth 2.0 tokens automatically under a monotonic `oauth_generation` guard and redacts secrets on every response/error.

### 3. Cloud Code Mode (`run_code`) on `POST /mcp`

Remote and cloud agents authenticate to `https://<username>.mcpfs.xyz/mcp` via MCP OAuth 2.1 (`src/account/mcp-oauth-as.ts`) and receive `search_tools`, `describe_tool`, `call_tool`, `run_code`, account management tools (`src/account/mcp-self.ts`), standard MCP Resources (`resources/list`, `resources/read`, `resources/templates/list`), the Final **SEP-2640** Skills extension (`io.modelcontextprotocol/skills` with `directoryRead: true`: `skills/list`, `skills/get`, `resources/directory/read` in `src/account/mcp/resources.ts`), and the **MCP Filesystems** extension (`io.modelcontextprotocol/resource-operations`: `resources/stat`, `resources/write`, `resources/delete` with atomic revision preconditions & secret scanning in `src/account/mcp/resource-ops.ts`) over `file:///skills/...` and `file:///workspaces/<name>/...`.

When an agent invokes `run_code` (`packages/mcpfs-server/src/codemode-runner.ts`):
1. The Worker queries `McpfsAccount.queryToolCatalog()` scoped to the caller's `allowedServers` and synthesizes typed `mcpfs.<server>.<tool>(args)` stubs.
2. The Worker spawns an ephemeral **Cloudflare Dynamic Worker** via `env.LOADER.get(ephemeralId, ...)` with:
   - **`globalOutbound: null`** — zero outbound internet egress from user/agent code.
   - **Ephemeral isolate ID** — no cross-run memory reuse.
   - **`McpfsToolBridge extends RpcTarget`** — the sole capability passed into the isolate, enforcing `allowedServers`, concurrency/call/timeout/output budgets (default 30s / ceiling 60s, default 32 / ceiling 100 tool calls, max 4 concurrent, 64 KiB script ceiling, 256 KiB output ceiling), and full `act_<base62>` logging on every tool call.
3. Tool calls cross the RPC bridge back into `McpfsAccount.invokeTool()`, where credentials stay encrypted, responses are redacted, and results return to the sandbox.

### 4. Local Execution (`codemode`) & Writable Git Repos

- **Local tool execution:** `/Users/Shared/mcpfs/servers/<server>/<tool>.ts` delegates to `/Users/Shared/mcpfs/client.ts` over `~/.config/mcpfs/mcpfsd.sock` (mode `0600`) or `MCPFS_URL` + `MCPFS_TOKEN` in sandboxes/CI. Socket RPC errors are redacted before returning.
- **Writable `skills/` and `workspace/<name>/`:** Local edits run a staged-index + pre-commit secret scan in `mcpfsd` before committing/pushing; web edits from `/skills` and the `/w/:name` Monaco IDE run server-side secret scanning in `src/account/repo-files.ts` before writing commits to Cloudflare Artifacts.

## Formal Verification & Static Guardrails

- **Spock (`spock 0.20.0`):** `specs/` contains **19 formal specs** checked with both bounded state exploration (`spock check specs`) and unbounded SMT inductive proofs (`spock prove specs --filter safe`), including `oauth_connector.spock`, `cloud_codemode.spock`, `agents_and_files.spock`, `account_sync.spock`, `mcp_oauth_as.spock`, `secret_redaction.spock`, and `daemon_lifecycle.spock`, paired with `vitest-spock` and Rust `spock_trace` conformance suites. Native SQLite-backed webhook DST lives in `specs-dst/` and runs with the same project-local CLI via `pnpm spock:dst`.
- **SemGuard 0.11.0 (`semguard.toml`):** Exact project-local npm pin and platform binaries in `pnpm-lock.yaml`; `pnpm semguard:check` runs the full strict check in-process (no background server). [Setup, smoke test, existing findings and CI status](docs/tooling/semguard.md). Enforces all **10 built-in language packs** (`typescript`, `rust`, `json`, `spock`, `structure`, `toml`, `yaml`, `python`, `datalog`, `bash`) plus **54 custom Datalog rules** under `.semguard/rules/*.dl` — including `require-global-outbound-null-in-codemode`, `require-allowed-servers-in-codemode-bridge`, `require-ephemeral-isolate-id-in-codemode`, `require-host-allowlist-in-connector-http`, `require-redirect-guard-in-connector-http`, `require-encrypt-provider-secret`, `no-payload-columns-in-call-log`, `no-infra-jargon-in-user-ui`, `no-dangerously-set-inner-html`, and workspace `MAJOR.MINOR.0` version checks.
- **Loom concurrency verification:** `crates/mcpfs-sync-core/` exhaustively tests daemon synchronization state under `RUSTFLAGS='--cfg loom'`.

## Key Files

| Path | Role |
| --- | --- |
| `packages/mcpfs-server/cloudflare.config.ts` | Cloudflare `cf` CLI config: Worker, Static Assets, `CDN` R2 (`mcpfs-cdn`), `ARTIFACTS`, sharded `Account` & `Identity` DOs, `EMAIL`, and `LOADER` (Dynamic Workers) |
| `packages/mcpfs-server/src/index.ts` & `src/routes/*` | Hono + Zod v4 API, stateless OAuth 2.1 DCR & AS endpoints, `/mcp`, `/api/*`, R2 CDN cache route, and SPA asset routing |
| `packages/mcpfs-server/src/codemode-runner.ts` | Cloud Code Mode (`run_code`): Dynamic Worker launcher (`env.LOADER`), `globalOutbound: null`, `McpfsToolBridge` RPC, and execution budgets |
| `packages/mcpfs-server/src/account-do.ts` & `src/account/*` | Per-username `Account` DO (CAS ownership, SQLite vault, catalog, providers, agents, repo files, `act_<base62>` `call_log`, Hibernatable WS, self-MCP) & per-email `Identity` DO |
| `packages/mcpfs-server/src/connectors/*` | OAuth 2.0 & API-key REST connector templates, host-allowlisted HTTP client, and auto-refreshing OAuth flow |
| `packages/mcpfs-server/src/secrets.ts` | AES-GCM envelope encryption + runtime secret redaction |
| `packages/mcpfs-server/src/projection/` | Schema → typed code-mode TypeScript generator |
| `packages/mcpfs-server/src/artifacts-sync.ts` | `isomorphic-git` diffing & pushing into Cloudflare Artifacts |
| `packages/mcpfs-server/web/` | React + Vite SPA (895 MCP catalog, `/agents/new`, `/w/:name` Monaco IDE, `/activity/:id`, `/settings`) |
| `crates/mcpfs/` | Rust `mcpfsd` daemon, loopback NFSv3 server, Keychain store, secret scanner, `create-worker` scaffold, and `mcpfs` CLI |
| `crates/mcpfs-sync-core/` | Loom-verifiable concurrent state primitives |
| `packages/mcpfs-cli/` | Fat `mcpfs-cli` npm launcher package |
| `sites/mcpfs.leostera.dev/` | Public site, `/llms.txt`, `/setup.md`, and `install.sh` |
| `specs/` & `.semguard/rules/` | 19 Spock formal specs and 54 custom SemGuard invariant rules |
