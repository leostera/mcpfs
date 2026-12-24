# Offline acceptance, one command

From the repository root:

```sh
node scripts/offline-acceptance.mjs
# Equivalent convenience entry point, if pnpm is already available:
pnpm acceptance:offline
```

The direct Node command does not require a package-manager executable. It resolves the checkout from the script's location, not your current directory, so an absolute script path also works from elsewhere.

## Prerequisites (explicit setup, not part of acceptance)

- Native-TypeScript-capable Node.js (22.18+, 23.6+, or 24+) and Git already installed; Bun already installed and on `PATH` for the existing Maps readiness suite.
- Root workspace dependencies provisioned from `pnpm-lock.yaml`, including `packages/mcpfs-server/node_modules/{typescript,vitest}` and root `node_modules/semguard/bin/semguard`.
- **Separate** groceries dependencies provisioned from `integrations/groceries/package-lock.json`, including that subtree's own TypeScript and Vitest. Root pnpm installation does not cover this standalone package.
- Generated local Worker declarations at `packages/mcpfs-server/.cloudflare/types/index.d.ts`.

On a fresh checkout, setup commands are **separate, explicit actions**:

```sh
pnpm install --frozen-lockfile
npm --prefix integrations/groceries ci --ignore-scripts
pnpm types
```

Dependency provisioning may need registry access unless the required artifacts are already cached. `pnpm types` generates local declarations; it is not a deployment. Use your normal approved setup process. The acceptance runner never invokes these commands, installs tools, repairs dependencies, calls provider smoke tests, or falls back to `npx`/downloads. Missing prerequisites block the whole run before any checks execute, with actionable diagnostics.

For isolated worktrees, already provisioned dependency trees and generated declarations may be reused explicitly when appropriate; this is not automatic and the runner does not verify lockfile-to-install consistency. Reproducible release verification should provision dependencies against the checkout's lockfiles rather than assume an old install is current.

## Checks, in order

| Check | Working directory / implementation |
| --- | --- |
| Runner contract + independent subprocess tests | Root; `node --test scripts/offline-acceptance.test.mjs scripts/offline-acceptance.qa.test.mjs` |
| Root Worker typecheck | `packages/mcpfs-server`; local `tsc --noEmit` |
| Root web typecheck | Same; local `tsc --noEmit -p tsconfig.web.json` |
| Complete root Worker tests | Same; local `vitest run --maxWorkers=4` |
| Separate groceries typecheck | `integrations/groceries`; its local `tsc --noEmit` |
| Complete separate groceries tests | Same; its local `vitest run`, including independent QA |
| Maps offline readiness | Root; `bun test docs/google-maps/readiness.test.ts` |
| SemGuard check | Root; local `semguard check --no-server` (strict, PASS only on exit 0) |

Local executables are addressed directly rather than via package lifecycle scripts. Root Vitest concurrency is capped at four workers to avoid flooding shared development hosts with the local Git-backed simulations; no tests, seeds, assertions or test timeouts are changed. No test-count thresholds are hardcoded: complete suites run, so new tests are included naturally. Test output and failures stream directly to the terminal; the final summary lists every scope. Every check uses a five-minute Node `spawnSync` timeout; this is not an OS-level process-tree hard-kill guarantee. Ordinary failures, launch errors and timeouts remain failures, but the remaining independent scopes still run. A child interrupted by a signal stops scheduling new checks and reports remaining checks as not run.

The runner prints the absolute worktree, exact HEAD, branch, Git cleanliness (including untracked files), and runtime versions. It checks Git identity/status again at completion and fails if they changed. A stable dirty checkout is allowed for development and clearly labelled **DIRTY**, not clean evidence. Git-ignored/generated files and changes that leave identical Git status are not detected. For final acceptance, commit your changes first and run on a clean, stable checkout. Do not edit or commit concurrently with acceptance.

## Result and exit status

- `0`: all checks passed and checkout identity/status stayed stable.
- `1`: any check failed/timed out/could not launch, or checkout metadata changed/became unavailable.
- `2`: missing prerequisites or unsupported arguments; no acceptance checks ran.
- `130` / `143`: child interrupted with `SIGINT` / `SIGTERM`; other child signals return `1`.

`--help` is supported. Unknown arguments fail closed; there are no skip switches or provider/live options. To retain a local evidence log without masking the runner's exit status:

```sh
set -o pipefail
node scripts/offline-acceptance.mjs 2>&1 | tee /tmp/mcpfs-offline-acceptance.log
```

Use a fresh path for each run if you need to preserve earlier logs. Logs contain test fixture output and checkout paths; review before sharing.

## Scope and remaining gates

This is the bounded TypeScript/everyday-integrations acceptance bundle, **not** every repository quality gate. It does not run Rust, Loom, Clippy, formal proofs, website builds, release/package validation, deployment, public grocery provider probes, Worker live smokes, mounts, or real Google Maps requests. Consult `CONTRIBUTING.md` for broader quality gates.

The chosen suites use synthetic fixtures/local operations; the runner does not establish an OS-level network sandbox. It does not load credentials or connect a provider itself, but it executes the checked-out tests with the inherited environment. Run only trusted repository code. Offline green does not establish external-provider availability, freshness, attribution-policy compliance, paid-service consent, OAuth readiness, or production readiness. Google Maps external launch gates remain separate and unchanged.
