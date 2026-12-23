# NEXT integration delivery evidence — 2026-12-23

## Delivered locally

Isolated concurrency worktree: `/Users/leostera/Developer/github.com/leostera/mcpfs/feat-next-offline-acceptance`, branch `feat/next-offline-acceptance`, based exactly on historical `6ed6aa0281b4b1ce28cfa54320b0b588f68956e1`. No push, merge into active main, release, installation into the user's runtime, deployment or provider connection was performed.

The single command is:

```sh
node scripts/offline-acceptance.mjs
# Optional existing-pnpm convenience alias:
pnpm acceptance:offline
```

Prerequisites, exact scopes, failure/interrupt behavior and exclusions: [offline acceptance tooling](../tooling/offline-acceptance.md).

## Independently reviewed integrations

| Owner's exact commit | NEXT import | Review and independent execution |
| --- | --- | --- |
| Groceries DX `0cc720b892e037c0ece5ca3ff2ec214753369246` | `1c09c2a` | Reviewed all eight files, parser reuse, no-value-echo diagnostics, fixed-loopback startup, occupied-port handling, synthetic SDK self-test and tests. Separate typecheck and **155/155 tests** pass; actual offline `selftest` and synthetic-identity `doctor` also pass. |
| Normalized raw results `374062d2e5a48be4f3f4ce68bf5ffea304492551` | `b10a2e2` | Reviewed all five files: same scoped/budgeted account invocation, unchanged default extraction/type overloads, opt-in raw envelope, tool-error versus transport-error behavior, source/content preservation and documented normalization/output limits. Both root typechecks pass; lossless/projector/self-MCP focused **41/41 tests** pass; complete root **382/382** pass. |
| Independent runner QA `141c1936cd0cb23ad8a8261578edf31d1fe35f5a` | `d525389` | Reviewed disjoint actual-process failure/prerequisite/signal/drift matrix and report, then ran it independently. |
| Portable fixtures + runtime regressions `0245192691dcaf08f2635be5531ab51be77d1b97` | `2417d8c` | Requested and reviewed portable executable discovery, deterministic absent-Bun PATH and harmless second-contract stub. Original process assertions retained; independent suite now 25 cases. |
| Final independent approval `2bfababebce439af375f84104066bf3ed7d650d1` | `06e6431` | Reviewer separately fetched and reviewed exact source fixes, verified unchanged QA file hash and **61/61** combined contract tests; no remaining runner-review blocker. |

All object transfers were local Git fetches; no remote/network fetch was needed. Historical Maps files, original `docs/qa/everyday-integrations-20261223.md` and groceries `test/qa.test.ts` are unchanged from the baseline. Active main was not edited or integrated.

## Full clean integration checkpoint

Command: `node scripts/offline-acceptance.mjs`.

Exact checked HEAD: `2417d8cbc1264b4006cc881a62378fcdcb8ceddb`; branch above; **clean before and after**, exit **0**. Local raw output: `/tmp/mcpfs-next-acceptance-reviewed.log`.

| Scope | Result |
| --- | --- |
| Source contracts + independent subprocess QA | **61 PASS** (36 + 25) |
| Root Worker and web typechecks | **Both PASS** |
| Entire root Worker suite | **51 files / 382 PASS** |
| Separate groceries typecheck | **PASS** |
| Entire separate groceries suite | **5 files / 155 PASS** |
| Maps synthetic readiness | **10 PASS**, 109 assertions |

The subsequent QA approval and this report change documentation only. The final delivery handoff reruns the same complete command on the final clean committed HEAD; `/tmp/mcpfs-next-acceptance-final.log` binds that run to its exact HEAD, branch and before/after cleanliness. Logs under `/tmp` are local execution evidence, not immutable/public release artifacts.

Runtime used for actual execution: Node `v26.13.0`, Bun `1.4.4`. Existing dependency trees and generated Worker declarations were explicitly copied clone-on-write into the isolated worktree before testing; no install or dependency download occurred. Lockfiles were unchanged. This is not a fresh lockfile-to-registry reproducibility audit.

## Failures found and fixed, not hidden

1. The initial clean `dc67e9c` all-scope run correctly returned **1**: root **365 PASS / 1 cache-DST test timeout at 60,000ms**. Groceries 135, Maps 10 and all typechecks still ran and passed. Raw failure remains `/tmp/mcpfs-next-acceptance-initial.log`.
2. The unchanged cache-DST file passed focused **7/7**. Running the complete root suite with four Vitest workers passed **366/366**. The runner now caps root concurrency at four to reduce shared-host oversubscription; no test filters, seeds, assertions, test timeouts or retry loop were introduced. Subsequent complete integrated runs passed 382 root tests. This reduces contention; it does not prove the simulations can never time out on an overloaded host.
3. Independent review found that the first native-TypeScript prerequisite admitted Node 23.0–23.5. The unchanged 25-case independent file reproduced **23 PASS / 2 FAIL** against that old guard. Fix `6177337ff91cf083942c48ca890588256c745f50` correctly admits 22.18+, 23.6+, or 24+; the same independent file then passed **25/25**, with combined contracts **61/61**. Reviewer hashes and red/green logs are in [the independent report](offline-acceptance-review-20261223.md).
4. Version-boundary checks inject version strings; they are not execution on every supported Node release. An additional attempt to launch an already installed Homebrew Node 24.16 binary failed before tests because its `libsimdjson.33.dylib` was missing. No runtime repair/download was attempted. Actual complete acceptance was on the working Node 26 runtime above.

## Remaining risks and excluded gates

- No real grocery provider availability/freshness/identity ownership or Google Maps/OAuth/paid-feature/attribution-policy/retention compliance is established. Existing external launch gates remain separate and blocked/unverified where previously documented.
- Raw result mode retains the normalized content/structuredContent envelope, not arbitrary wire bytes, and consumers must deliberately preserve/display attribution. Existing codemode redaction and output truncation still apply.
- Dependency provisioning is explicit and separate. There is no install/repair/network/provider fallback. The checked-out suites are trusted local code with inherited environment, not an OS-level network sandbox.
- Git evidence does not detect ignored/generated changes or content edits that leave identical status. Final evidence requires a stable clean checkout; do not edit concurrently.
- This bounded bundle does not run Rust/Loom/Clippy/formal proofs/SemGuard/site/release/package/live-Worker/mount gates. It is local implementation acceptance, not production or release approval.
