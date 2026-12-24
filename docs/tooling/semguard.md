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

With pinned SemGuard **0.11.0**, `check --no-server` (and cold `--no-cache --format json`) reports **0 errors and 491 warnings**, exit **0**. All **293 rules**, including **54 project rules**, load and run across the 10 configured language packs. Rule sources, deny/warn/off settings, and existing file exclusions remain unchanged; no baseline or suppression is added.

The previous **7** `structure/no-module-cycles` errors in `packages/mcpfs-server/src/account/` were resolved at `4384e43` (`4384e43bbf0b3da4eb2fd103c8d39942d6ab57bc`) by extracting shared types into the type-only leaf module `packages/mcpfs-server/src/account/mcp/self-types.ts`.

The **491 warnings** remain visible and unwaived; warning cleanup is separate future work.

## Offline acceptance and CI status

`node scripts/offline-acceptance.mjs` (and `pnpm acceptance:offline`) runs the strict project-local `SemGuard check` scope (`node_modules/semguard/bin/semguard check --no-server`, passing only on exit **0**) as a regression guard so deny-level errors cannot silently return. A check failure must not be ignored or converted to success.

The existing `.github/workflows/release.yml` is release-only and has no SemGuard invocation; release/CD behavior remains unchanged.
