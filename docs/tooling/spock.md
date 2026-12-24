# Spock tooling

`mcpfs` pins Spock **0.20.0** as a project-local toolchain: the `spock-cli` CLI
(root `devDependencies`), `vitest-spock` (`packages/mcpfs-server`), and the Rust
`spock_trace` crate (`crates/mcpfs` and `crates/mcpfs-sync-core`). Do not install
a global Spock binary or override the project-local executable.

## Setup

From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm exec spock --version   # spock 0.20.0
pnpm types
```

The native webhook DST driver needs **Bun** on `PATH` (the repository's existing
Maps readiness tests use it as well). Rust checks use the workspace toolchain and
`cargo gc`.

## What is checked

- `specs/` contains 19 finite and temporal formal models. `spock check`
  explores the finite models; `spock prove --filter safe` proves the selected
  safety models via SMT (native solver by default; Z3/CVC5 optional).
- `specs-dst/inbound_webhooks.spock` is a native simulation configuration kept
  outside `specs/`. It drives the production webhook path against file-backed
  SQLite through `packages/mcpfs-server/test/inbound-webhook-dst.ts`.
- `packages/mcpfs-server/test/spock-conformance.test.ts` and the Rust
  `spock_trace` tests exercise runtime conformance to the formal models.
- The ordinary `pnpm acceptance:offline` bundle covers offline product behavior;
  it does **not** run formal checks or native Spock DST.

## Reproducible commands

```bash
# Formal model checks and unbounded proofs
pnpm spock:check
pnpm spock:prove

# Real SQLite-backed webhook simulation (seeds 0-7, 32 steps per seed)
pnpm spock:dst
pnpm spock:dst --seed 0   # deterministic single-seed replay

# Runtime conformance and workspace checks
pnpm test
cargo gc test --workspace
RUSTFLAGS='--cfg loom' cargo gc test -p mcpfs-sync-core --lib

# Lint and offline acceptance
cargo gc clippy --workspace --all-targets
pnpm acceptance:offline
```

## Upgrade notes: 0.15.0 to 0.20.0

Spock 0.20.0 rejects the old closure syntax in temporal properties and fairness
constraints. The migration in `specs/account_sync.spock` and
`specs/device_session_lifecycle.spock` is mechanical and semantics-preserving:
`|s: State| expr` becomes `fn(s: State) { expr }`. No guarantee, reachability,
or property was removed or weakened.

The CLI, Vitest integration, and Rust trace crate are all pinned to `0.20.0` in
the workspace manifests and lockfiles. `pnpm spock:dst` uses the same
project-local CLI and `--root .` so the DST configuration resolves the shared
specs import explicitly.

## Validation record (2026-12-23/24)

- Official latest stable release: `leostera/spock` `v0.20.0` (npm `spock-cli`
  and `vitest-spock` `0.20.0`).
- Model checks after the closure migration (default COI+POR reductions): **149/149** models passed.
- Unbounded proofs: **33/33** safe models passed, zero unchecked.
- Root Vitest: **58 files / 541 tests** passed.
- Rust workspace tests passed, including `spock_trace` `0.20.0`.
- Loom concurrency tests: **15/15** passed.
- `cargo gc clippy --workspace --all-targets`: exit 0 (one existing
  `needless_pub_self` warning in the `mcpfs` library).
- `pnpm acceptance:offline`: passed all offline checks (runner contracts, Worker
  and web typechecks, root and groceries tests, Maps readiness). This is offline
  acceptance, not live-provider or release approval.
- Native webhook DST (`pnpm spock:dst`, Bun 1.4.5, file-backed SQLite): **1/1**
  passed (8 seeds, actions 5/5, fields 11/11); `pnpm spock:dst --seed 0`
  replay passed.
