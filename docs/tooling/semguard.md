# SemGuard tooling

## Setup and checks

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm exec semguard --version  # semguard 0.11.0
pnpm semguard:test
pnpm semguard:check
```

The official `semguard` npm package is pinned exactly to **0.11.0** in the root development dependencies. The lockfile records integrity hashes for the launcher and all five optional platform packages at that same version (macOS arm64/x64, Linux arm64/x64, Windows x64). Keep optional dependencies enabled. No global install, install script, or background server is needed. Leave `SEMGUARD_BIN` unset: that upstream override deliberately bypasses the packaged binary.

`semguard:check` runs the full existing configuration in-process and preserves the checker's exit code. For a cold, machine-readable check without writing the SemGuard cache:

```sh
pnpm --silent semguard:check --no-cache --format json
```

`semguard:test` uses the real project-local CLI in a temporary directory. It loads every existing custom rule, checks a clean fixture, then verifies that a prohibited `console.log` in server source causes an error and exit 1. It is a tooling smoke test, **not** a replacement for the whole-repository check.

## Version provenance

Verified 2026-12-23 against first-party sources:

- [Latest stable GitHub release: v0.11](https://github.com/leostera/semguard/releases/tag/v0.11), version 0.11.0, published 2026-12-16. Release source and peeled tag: `55ef6ef7c0b8f8cd7eb6ad9007a07fd2dc93724d`.
- [npm metadata](https://registry.npmjs.org/semguard): `latest` is 0.11.0 and the repository is `leostera/semguard`.
- [crates.io metadata](https://crates.io/api/v1/crates/semguard): latest stable is 0.11.0 from the same repository.

## Existing findings, not waived

On the pre-upgrade source tree `c4fffe416907a501d69235117158c55d78ad3ca4`, SemGuard 0.11.0 with `check --no-server --no-cache --format json` reports **7 errors and 491 warnings**, exit **1**. The tooling candidate produces exactly the same normalized violations, including bindings and status; none are new. All **293 rules**, including **54 project rules**, load successfully. The 10 configured language packs, rule sources, deny/warn/off settings and existing file exclusions remain unchanged. No baseline or suppression is added.

All seven errors are `structure/no-module-cycles`, in one existing dependency component:

| File under `packages/mcpfs-server/src/` | Line |
| --- | ---: |
| `account/discover.ts` | 5 |
| `account/event-subscriptions.ts` | 11 |
| `account/mcp-self.ts` | 2 |
| `account/mcp/native-file-tools.ts` | 14 |
| `account/oauth-flow.ts` | 44 |
| `account/sep3415-events.ts` | 20 |
| `account/upstream-webhooks.ts` | 6 |

These existing findings remain visible and failing; this tooling upgrade does not refactor application dependency cycles or claim the repository-wide gate is green. Warning cleanup is likewise separate work.

## CI status

The existing `.github/workflows/release.yml` has no SemGuard invocation. This upgrade leaves release/CD behavior unchanged and does not introduce a new always-red required gate. The pinned install and strict check above can be used in CI when the existing findings have been addressed; a check failure must not be ignored or converted to success. The bounded offline acceptance bundle still excludes this separate quality gate.
