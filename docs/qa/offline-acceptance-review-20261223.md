# Independent offline acceptance runner review — 2026-12-23

## Verdict

**APPROVE runner candidate `dc67e9ce015b9d19d7b745cc332d3f5c5d3d16b6` for its documented bounded orchestration scope.** No blocking defect found in prerequisite handling, scope selection, error propagation or checkout-evidence handling exercised below.

This approval is **not** a claim that the complete integrated product acceptance is green. The initial real all-scope run reported by the implementation owner remains failed evidence: root 365 pass / 1 cache-DST timeout at 60,000ms; remaining product scopes passed. The runner correctly returned 1, continued separate scopes and printed the failure. The owner is investigating that underlying test and owns the final clean integrated run. QA did not retry, weaken or mask it.

## Follow-up review: bounded concurrency and native-TypeScript prerequisites

Reviewed runner-only follow-up commits separately from newly integrated DX/lossless product code:

- **APPROVE** `ccab5a810ee564b9e887573f3eead9b23755bcb0`: only root Vitest argv gains `--maxWorkers=4`, with matching contract/docs. Exactly three files, four insertions/four deletions. No test filters, seeds, assertions or test timeouts changed. Imported in QA as `678293b`.
- Historical finding on `322ef44f92d50c314d25f8906efe7dff52d3a8da` (now fixed by `6177337`, reviewed below): it raises the native-TypeScript prerequisite to 22.18, but had a runtime-boundary hole: its `major > 22` branch admits Node 23.0–23.5, before native type stripping became default in 23.6. The groceries CLI children are invoked without a strip-types flag. No actual Node 23 binary was downloaded or run; injected-version tests directly reproduce the incorrect prerequisite decision.

After these two exact runner deltas, original 30 contracts plus unchanged 19 independent process cases passed **49/49**, `/tmp/mcpfs-next-acceptance-qa-followup.log`. Existing diagnostic `/tmp/mcpfs-next-root-workers4.log` reports full root **366/366 PASS**, 36.29s; the initial default-concurrency failure remains retained. Owner separately reports integrated `b10a2e2` full acceptance green (382 root / 155 groceries / 10 Maps / 30 contracts), `/tmp/mcpfs-next-acceptance-builders.log`; this is owner execution evidence, not a new reviewer full-suite run.

At owner request, the independent fixtures now discover tools using the caller's executable `PATH` only, while all other child environment remains deliberately constructed. The absent-Bun case uses a temporary PATH containing **only a symlink to resolved Git**, so it does not assume Homebrew or Bun absence from `/usr/bin`. A harmless no-marker/no-recursion independent-contract stub is written into each synthetic checkout, supporting the planned explicit second Node contract-test argument. No original failure-propagation assertions were weakened.

Added six native-TypeScript version-boundary cases: reject 23.0/23.5 before checks, accept 22.18/23.6/24/26. On current `322ef44`, the updated independent suite is **23 PASS / 2 FAIL out of 25**; only the two unsupported 23.x decisions fail (`/tmp/mcpfs-next-acceptance-qa-portable-runtime-red.log`). Source owner was notified directly; no implementation edits by reviewer. This red result is retained as historical regression evidence, not the current fixed status.

### FINAL follow-up verdict: APPROVE

Independently reviewed exact source deltas `13ab3441a9a68aa11ade525c1bd134b6adcc930f` and `6177337ff91cf083942c48ca890588256c745f50`; imported only those runner/docs/contract changes into QA as `a7010d0` and `558b316`. The default contract scope now explicitly runs both original and independent files; synthetic fixtures supply the harmless second-file stub and do not recurse or duplicate scope markers. Documentation correctly qualifies Node spawnSync cancellation rather than claiming process-tree hard killing. The fixed prerequisite accepts 22.18+, 23.6+ and 24+ and rejects 23.0–23.5 before checks.

**Same unchanged 25-case independent file**, SHA-256 `cc972487c6141e4e13b0c6cf5ed3530483066677b1f8cd1f81eb02bed84000f0` before/after the two source picks: historical 23 PASS / 2 FAIL becomes **25 PASS**. Combined command `node --test scripts/offline-acceptance.test.mjs scripts/offline-acceptance.qa.test.mjs` now passes **61/61** (36 source contracts + 25 independent), 11.23s; `/tmp/mcpfs-next-acceptance-qa-runtime-fixed.log`. Before/after hashes recorded separately in `/tmp/mcpfs-next-acceptance-qa-runtime-{before,after}.sha256`. `git diff --check` PASS.

**Approve** the worker cap, widened contract scope and fixed native-TypeScript prerequisite. No remaining runner-review blocker. Reviewer does not claim a new full integrated product run: owner still owns the clean final-HEAD acceptance evidence after integrating these QA commits. Prior default-concurrency failure and the historical `322ef44` false prerequisite are not erased, retried away or represented as current failures. No implementation edits, installs, provider calls, credentials or deployment by QA.

## Candidate and isolation

- Source reviewed read-only: `/Users/leostera/Developer/github.com/leostera/mcpfs/feat-next-offline-acceptance`.
- Exact candidate parent: frozen baseline `6ed6aa0281b4b1ce28cfa54320b0b588f68956e1`.
- Independent concurrency clone: `/tmp/mcpfs-next-acceptance-review-20261223`, branch `test/next-offline-acceptance-qa-20261223`, pinned to the exact candidate.
- Exact implementation diff: `scripts/offline-acceptance.mjs`, `scripts/offline-acceptance.test.mjs`, new `docs/tooling/offline-acceptance.md`, one root `package.json` convenience script. No dependency/lockfile changes.
- Reviewer adds only disjoint `scripts/offline-acceptance.qa.test.mjs` and this report. No implementation source edits or changes to frozen historical artifacts, active main, provider credentials, connections or production resources. No install, network dependency fetch, push or deployment.

## Independent evidence

Runtime: Node `v26.13.0`, Bun `1.4.4` on this Mac. Existing 29 contract tests use injected child outcomes; the additional 19 tests use **actual disposable Node/Bun/Git subprocesses** against synthetic temporary repositories. Required dependency paths contain explicit stand-in scripts, not real product dependencies. Their environment is a small constructed local environment without caller/provider credentials. Every executed scope writes its marker outside the synthetic Git checkout. Tests create and remove only their own disposable fixtures.

The added tests establish:

- All seven exact scopes execute once in order, with their planned command/argv/cwd, including paths containing spaces. Root Worker/web typechecks, root tests, separate groceries typecheck/tests and Maps are distinct.
- A real nonzero child outcome in **each** of the seven scopes produces final exit 1, never a green summary, and does not skip remaining independent scopes.
- Actual absence of each of the four local executable paths or generated declarations exits 2 before any scope executes. Actual absent Bun also exits 2; no install/package-manager fallback is launched.
- Actual root-test child SIGINT/SIGTERM/SIGKILL produces 130/143/1 respectively and marks the three remaining scopes not run, rather than green or silently skipped.
- Actual Git-visible file creation during checks makes otherwise green scopes fail final checkout-evidence validation.
- Missing final Git evidence cannot certify otherwise green scopes.

All executable subprocesses in these added tests are local stand-ins or local Git metadata operations; no real provider requests, listeners, package installation or product-suite retries are performed. The test captures inherited child output only to keep the independent test log legible; timeout/cwd/argv orchestration is otherwise preserved.

## Exact commands and results

From the independent clone unless stated otherwise:

| Command | Result |
| --- | --- |
| `node --test scripts/offline-acceptance.test.mjs` | **29 PASS**; `/tmp/mcpfs-next-acceptance-qa-contracts.log` |
| `node scripts/offline-acceptance.mjs` in the genuinely unprovisioned fresh clone | **Expected exit 2**, five explicit missing-prerequisite diagnostics, no RUN scopes, no installation; `/tmp/mcpfs-next-acceptance-qa-preflight.log` |
| `node --test scripts/offline-acceptance.qa.test.mjs` initial process matrix | **17 PASS** before adding the two extra real signal variants; `/tmp/mcpfs-next-acceptance-qa-process-tests.log` |
| `node --test scripts/offline-acceptance.test.mjs scripts/offline-acceptance.qa.test.mjs` | **48 PASS** (29 original + 19 independent), 12.05s; `/tmp/mcpfs-next-acceptance-qa-combined.log` |
| `git diff --check` | PASS |

The independent file is disjoint from the original implementation's 29-case contract file. At initial `dc67e9c` it ran explicitly via the combined command, not the runner's first scope. Subsequently the source owner widened that scope in reviewed `13ab344` to name both files; this review did not silently edit the implementation plan. Final source contracts count is 36, as recorded above.

## Static review and boundaries

- Local Node scripts are addressed directly, with no shell, npx, install/repair fallback, skip switches, implicit provider probes or package lifecycle commands. Root `acceptance:offline` is only a convenience entry point to the same script.
- Missing prerequisites block the entire plan. Ordinary failures, spawn errors and timeouts do not become success; independent scopes continue. Signals have explicit non-success exits and not-run status.
- Git HEAD/branch/porcelain evidence is printed before/after; stable dirty development trees are honestly labelled. Documentation explicitly excludes Git-ignored changes and content changes that leave identical status from this check, and requests clean stable final runs.
- Existing docs accurately distinguish explicit dependency/type generation from acceptance. A copied or older install is not asserted to match current lockfiles. The runner does not implement an OS-level network sandbox; checked-out tests run as trusted local code with inherited environment.
- The five-minute per-check setting is Node's `spawnSync` timeout, not an independently proven process-tree hard-kill guarantee; this review does not claim stronger cancellation semantics than that primitive provides.
- Broader Rust/formal/site/release/deployment/provider gates are intentionally excluded and documented. Google retention/attribution/commercial/paid-feature gates remain separate.

## Initial underlying product failure (not an orchestration defect)

Read existing owner log `/tmp/mcpfs-next-acceptance-initial.log`: `test/server-cache-dst.test.ts` deterministic chaos-seed test timed out at 60,000ms; runner recorded `FAIL (exit 1): Root tests`, subsequently ran both groceries scopes and Maps, then returned failed summary on unchanged clean `dc67e9c`. This is correct runner failure propagation. No rerun of that product test was conducted by this reviewer; the initial failure is not overwritten or presented as a runner PASS.
