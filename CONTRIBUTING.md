# Contributing to mcpfs

Thanks for helping build `mcpfs`. This repo uses a clean split between the Cloudflare Worker backend (TypeScript), the native volume daemon & CLI (Rust + `tokio` + `nfsserve`), formal models (Spock), and the public site.

## Prerequisites

- **Node.js 22.6+** (native TypeScript execution is used by generated `/Users/Shared/mcpfs/` modules and smoke tests)
- **pnpm** (workspace package manager; `cf` CLI is installed as a project devDependency — use `pnpm exec cf`)
- **Rust (stable)** with **`cargo gc`** (builds `mount/` → `bin/mcpfs`)
- **git** with **`git twig`** for linked worktrees
- **Spock 0.20.0** (pinned project devDependency `spock-cli`) — model checks, proofs and native webhook DST; use `pnpm exec spock` (no global installation)
- **Bun** on `PATH` — native webhook DST and Maps readiness tests
- **SemGuard 0.11.0** (exact project devDependency `semguard`) — static invariant checker (`semguard.toml`); use `pnpm semguard:check`

## Repository Layout

```text
.
├── Cargo.toml                   # Rust workspace root
├── crates/
│   ├── mcpfs/                   # Rust daemon (mcpfsd), NFSv3 filesystem, CLI, DST & spock_trace tests
│   └── mcpfs-sync-core/         # Loom-verifiable concurrency primitives
├── packages/
│   ├── mcpfs-server/            # Cloudflare Worker, McpfsAccount, McpfsDirectory, projector, tests & cf config
│   └── mcpfs-cli/               # Fat npm package template (all platform binaries, self-optimizing launcher)
├── sites/mcpfs.leostera.dev/    # Documentation & landing site (Vite + cf CLI)
├── scripts/                     # End-to-end smokes (smoke-e2e.ts, smoke-volume.ts) and npm packaging
├── specs/                       # Spock formal specs
└── semguard.toml                # SemGuard project invariant rules
```

## Local Setup

```bash
pnpm install --frozen-lockfile
pnpm exec spock --version # spock 0.20.0
pnpm exec semguard --version
pnpm types
```

Build the native `mcpfs` binary (always via `cargo gc`):

```bash
cargo gc build --release -p mcpfs && mkdir -p bin && cp target/release/mcpfs bin/mcpfs
```

Run the local Cloudflare Worker + local Artifacts store:

```bash
pnpm dev
```

Run the website locally:

```bash
pnpm --dir sites/mcpfs.leostera.dev dev
```

## Quality Gates

Every change merged to `main` must pass all gates cleanly:

```bash
# 1. TypeScript types, unit tests & vitest-spock conformance
pnpm types
pnpm typecheck
pnpm test

# 2. Rust daemon & CLI tests, DST, spock_trace conformance & loom concurrency model checking
cargo gc test --workspace
RUSTFLAGS='--cfg loom' cargo gc test -p mcpfs-sync-core --lib
cargo gc clippy --workspace --all-targets

# 3. Formal specs (finite checks + SMT unbounded inductive proofs) & static invariants (must be 0 violations)
pnpm spock:check
pnpm spock:prove
pnpm spock:dst # real SQLite webhook simulation: seeds 0–7, 32 steps/seed, strict coverage
pnpm spock:dst --seed 0 # deterministic replay
pnpm semguard:check

# 4. End-to-end live Worker + volume smoke tests
pnpm smoke:e2e
pnpm smoke:volume

# 5. Website tests & build (when touching sites/)
pnpm --dir sites/mcpfs.leostera.dev test
pnpm --dir sites/mcpfs.leostera.dev build
```

SemGuard is installed locally by `pnpm install --frozen-lockfile`, including its optional platform binary; no global install is needed. Keep optional dependencies enabled and leave `SEMGUARD_BIN` unset to use the pinned binary. `pnpm semguard:test` verifies the actual CLI and custom-rule failure path in an isolated fixture. See [SemGuard tooling](docs/tooling/semguard.md) for the full check, existing findings, and CI status. The check remains strict; the fixture smoke is not a substitute for it.

> Note: `smoke:e2e` and `smoke:volume` spawn isolated `cf dev` instances on dedicated ports (`8791` / `8792`) and temporary mount directories so they do not disturb a running dev gateway on `8787` or `/Users/Shared/mcpfs`.

The CLI, `vitest-spock` and Rust `spock_trace` are pinned to **0.20.0** in the
workspace manifests and lockfiles. See [Spock tooling](docs/tooling/spock.md) for
setup, scope, reproducible commands and the upgrade validation record. The ordinary
`pnpm acceptance:offline` bundle does not run formal checks or native Spock DST.

## Git & Worktree Workflow

This repository uses the `<repo>/main` + sibling worktree layout via `git twig`:

```bash
# Start a feature or fix in a sibling worktree
git twig add -b feat/my-change ../feat-my-change HEAD

# Before integrating, rebase onto latest main
git fetch origin
git rebase origin/main

# Fast-forward integrate into main, push, and clean up
git -C ../main merge --ff-only feat/my-change
git -C ../main push origin main
git twig remove ../feat-my-change
```

## Engineering Conventions

- **Clean cutovers:** Replace superseded designs completely rather than keeping unused compatibility shims.
- **Parse, don't validate:** Parse untrusted HTTP, JSON, path, and header inputs into precise domain types at the boundary (`src/types.ts`).
- **Explicit invariants:** Encode critical invariants in types, Spock specs (`specs/`), and SemGuard rules (`semguard.toml`).
- **Zero secrets in Git or disk plaintext:** Upstream MCP credentials stay AES-GCM encrypted inside `McpfsAccount`; local device tokens live in macOS Keychain; never commit tokens or test credentials.
- **Durable Objects use `durability`:** All scheduled work, retries, and alarms in `McpfsAccount` go through `DurabilityScheduler`, `Durability`, and `DurabilityAlarms`.

## Versioning & Releases

- **Release cadence:** All workspace packages (`Cargo.toml`, `package.json`, `mcpfs-server`, `mcpfs-cli`, self-MCP `serverInfo`) advance in lockstep on a **`MAJOR.MINOR.0`** cadence (`0.4.0`, `0.5.0`, …), enforced by SemGuard rules in `.semguard/rules/`.
- **Zero-secret OIDC releases:** Tagging `v<MAJOR>.<MINOR>.0` runs GitHub Actions with OIDC trusted publishing to publish binaries to **GitHub Releases**, `mcpfs-cli` to **npm**, and `mcpfs` to **crates.io** without long-lived registry tokens.
