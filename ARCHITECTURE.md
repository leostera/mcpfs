# Architecture

`mcpfs` splits MCP integration into two planes on Cloudflare:

1. **The Git Plane (Cloudflare Artifacts):** Compiled, versioned TypeScript bindings (`servers/`), reusable agent scripts (`skills/`), and per-task workspaces (`workspace/<name>/`). Zero secrets ever enter Git.
2. **The Control & Execution Plane (Cloudflare Worker + `durability` Durable Object):** Holds encrypted upstream credentials, manages per-device sessions, discovers upstream MCP schemas, and proxies every tool call with response redaction.

## High-Level Topology

```text
┌──────────────────────────────────────────────────────────────────────┐
│ Developer Mac / Sandbox                                              │
│                                                                      │
│   Agent TS script                                                    │
│     import linear from "/Volumes/mcpfs/servers/linear"               │
│          │                                                           │
│          ▼                                                           │
│   /Volumes/mcpfs/client.ts   (zero tokens, zero secrets)             │
│          │  HTTP over Unix socket (~/.config/mcpfs/mcpfsd.sock 0600) │
│          ▼                                                           │
│   mcpfsd (local daemon + loopback NFSv3 server on /Volumes/mcpfs/)   │
│     ├─ reads device token from macOS Keychain (dev.leostera.mcpfs)   │
│     ├─ pulls u-<user>-servers  ──► /Volumes/mcpfs/servers/   (RO)    │
│     ├─ syncs u-<user>-skills   ──► /Volumes/mcpfs/skills/    (RW)    │
│     └─ syncs u-<user>-ws-<n>   ──► /Volumes/mcpfs/workspace/<n> (RW) │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ HTTPS  Authorization: Bearer mcpfs_dev_...
                                ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Cloudflare Edge                                                      │
│                                                                      │
│   Worker (src/index.ts)                                              │
│     ├─ Verifies Cloudflare Access JWT (JWKS) / admin token on login  │
│     ├─ Parses userId from mcpfs_dev_<b64url(userId)>.<secret>        │
│     └─ Routes O(1) to AccountDO(userId) — no central lookup DB       │
│                               │                                      │
│                               ▼                                      │
│   AccountDO (durability + SQLite, 1 per user)                        │
│     ├─ Verifies SHA-256(device token) + expiry / revocation          │
│     ├─ Decrypts upstream MCP headers (AES-GCM, MCPFS_MASTER_KEY)     │
│     ├─ Serialized durable syncServers() -> Cloudflare Artifacts      │
│     ├─ Calls upstream MCP server (tools/call)                        │
│     └─ Scrubs sensitive secrets (>= 12 chars) from response/errors   │
│                               │                                      │
│                               ▼                                      │
│   Cloudflare Artifacts Namespace ("mcpfs")                           │
│     ├─ u-<userSlug>-servers    (RO for clients; written by AccountDO)│
│     ├─ u-<userSlug>-skills     (RW for clients)                      │
│     └─ u-<userSlug>-ws-<name>  (RW; 1 Artifacts repo per folder)     │
└──────────────────────────────────────────────────────────────────────┘
```

## Core Flows

### 1. Login & Bootstrap (`mcpfs login <worker-url>`)

1. The CLI authenticates against `POST /api/login` (via Cloudflare Access JWT, `MCPFS_ADMIN_TOKEN`, or loopback local-dev mode).
2. The Worker resolves `userId` and invokes `AccountDO(userId).createDeviceSession()`.
3. `AccountDO` generates a device token:
   ```text
   mcpfs_dev_<base64url(userId)>.<32-random-bytes-base64url>
   ```
   Only `SHA-256(token)` is persisted in SQLite. Encoding `userId` in the prefix gives O(1) Durable Object routing without a central database while keeping verification strictly unforgeable inside `AccountDO`.
4. The CLI stores the token in **macOS Keychain** (`dev.leostera.mcpfs`) and starts `mcpfsd`.
5. `mcpfsd` calls `GET /api/bootstrap` with the device token. `AccountDO` mints short-lived, repo-scoped Cloudflare Artifacts Git tokens for `u-<userSlug>-servers`, `u-<userSlug>-skills`, and all existing `u-<userSlug>-ws-<name>` repos.
6. `mcpfsd` hydrates `/Volumes/mcpfs/`. Every MCP server previously added from any machine appears immediately under `/Volumes/mcpfs/servers/`.

### 2. Server Registration & Compilation (`mcpfs add linear <url>`)

1. `mcpfs add` prompts for optional auth headers/tokens via hidden TTY prompt, stdin, or `op://` 1Password lookup (avoiding shell history exposure) and calls `POST /api/servers/linear`.
2. `AccountDO` encrypts the upstream headers with AES-GCM (`src/secrets.ts`), increments monotonic `configVersion`, and runs a serialized `syncServers` operation.
3. `AccountDO` connects to each configured upstream MCP server (`initialize` + `tools/list`), compiles each server into Anthropic code-mode TypeScript modules (`src/projector.ts`):
   - `package.json` (`{ "type": "module" }`)
   - `client.ts`
   - `servers/<server>/<tool>.ts` (typed input/output interfaces + `export async function`)
   - `servers/<server>/index.ts` (named exports + `export default { ... }`)
4. Before pushing, a projection invariant verifies zero registered secret values appear in any emitted file.
5. `src/artifacts-sync.ts` diffs and pushes a clean commit to `u-<userSlug>-servers` in Cloudflare Artifacts via `isomorphic-git` over an in-memory filesystem.
6. `mcpfsd` pulls the new commit (triggered immediately via its Unix socket or background poll) so `/Volumes/mcpfs/servers/linear/` appears live.

### 3. Live Tool Execution (`await linear.listIssues()`)

1. An agent runs TypeScript importing `/Volumes/mcpfs/servers/linear`.
2. `listIssues.ts` delegates to `callMCPTool("linear", "list_issues", input)` in `/Volumes/mcpfs/client.ts`.
3. `client.ts` checks for `MCPFS_URL` + `MCPFS_TOKEN` (used in Cloudflare Sandboxes / CI). When unset, it sends `POST /rpc` over the local Unix socket (`~/.config/mcpfs/mcpfsd.sock`, mode `0600`).
4. `mcpfsd` reads the device token from macOS Keychain and forwards `POST <worker>/api/rpc`.
5. The Worker routes to `AccountDO(userId)`, which verifies the device token, decrypts Linear's upstream credentials, executes the MCP `tools/call` RPC, scrubs any registered secret values (≥ 12 chars) from the response/error payload, and returns the JSON result.

### 4. Writable `skills/` and Per-Folder `workspace/<name>/`

- **`/Volumes/mcpfs/skills/`** is backed by `u-<userSlug>-skills`. Writes flush to the local clone and schedule a debounced Git commit + push.
- **`/Volumes/mcpfs/workspace/<name>/`** lazily provisions a dedicated Artifacts repo (`u-<userSlug>-ws-<name>`) via `POST /api/workspaces/:name` on `mkdir`. Each workspace has its own Git history, independent Artifacts storage quota, and can be forked via `repo.fork()` for sub-agents or Sandboxes.
- **Pre-commit leak scan:** Before committing any change in `skills/` or `workspace/*`, `mcpfsd` scans staged content for known secret patterns (API keys, private key blocks, JWTs, `mcpfs_dev_` tokens) and refuses the commit if a leak is detected.

## Reliability & Correctness Invariants

- **`durability` Durable Object orchestration:** `AccountDO` uses `DurabilityScheduler` (`alarmConcurrency: 1`), `Durability` retryable async operations for background syncs, and `DurabilityAlarms` for scheduled pruning of expired device sessions.
- **No stale projection regressions:** All syncs acquire an `AsyncMutex`. If `configVersion` advances while upstream discovery is in flight, the sync discards the stale projection and re-runs (or schedules a durable follow-up) rather than pushing an older tree over a newer commit.
- **Control-plane fail-closed auth:** `src/auth.ts` cryptographically verifies `Cf-Access-Jwt-Assertion` against the team JWKS (never trusting raw email headers) and fails closed on non-loopback hosts when auth env vars are unset.
- **Formal verification & static guardrails:**
  - `specs/*.spock` model-check concurrent sync serialization, token pruning alarms, and NFS Stat-to-Open consistency with [Spock](https://spock.leostera.dev).
  - `semguard.toml` enforces zero-violation static invariants (Access JWT verification, mode-bit diffing, PID safety, no secret leaks) with [SemGuard](https://semguard.leostera.dev).

## Key Files

| Path | Role |
| --- | --- |
| `packages/mcpfs-server/cloudflare.config.ts` | Cloudflare `cf` CLI Worker, Artifacts, Email, `AccountDO` & `DirectoryDO` config |
| `packages/mcpfs-server/src/index.ts` | Worker router, device-token O(1) routing, `/u/:username/api/*` & email auth API |
| `packages/mcpfs-server/src/account-do.ts` | Per-user `durability` Durable Object (creds, sessions, sync, RPC) |
| `packages/mcpfs-server/src/directory-do.ts` | Global `durability` Durable Object (email ↔ username registry & login challenges) |
| `packages/mcpfs-server/src/secrets.ts` | AES-GCM envelope encryption + Varlock-style runtime secret redaction |
| `packages/mcpfs-server/src/projector.ts` | JSON Schema → Anthropic code-mode TypeScript generator |
| `packages/mcpfs-server/src/artifacts-sync.ts` | `isomorphic-git` diffing & pushing into Cloudflare Artifacts |
| `packages/mcpfs-server/src/auth.ts` | Cloudflare Access JWKS verification & fail-closed control-plane auth |
| `crates/mcpfs/` | Rust `mcpfsd` daemon, loopback NFSv3 server, Keychain store, secret scanner, and `mcpfs` CLI |
| `crates/mcpfs-sync-core/` | Loom-verifiable concurrent state primitives |
| `packages/mcpfs-cli/` | Fat `mcpfs-cli` npm package template |
| `sites/mcpfs.leostera.dev/` | Public site, `/llms.txt`, and `install.sh` |
| `specs/` | Spock formal models |
