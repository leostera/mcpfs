# Independent everyday integrations QA — 2026-12-23

## Scope and isolation

Read-only product review, synthetic/offline tests and this report only. No provider signup, billing, credentials, connections, purchases, deployment, push or release. No real user logs or secrets inspected. Groceries lead already performed the public unauthenticated smoke; QA did not repeat it.

- Preserved active checkout: `/Users/leostera/Developer/github.com/leostera/mcpfs/main`, SHA `988575b86656bead6a223d96aacdc3fb60d1806b`.
- Shared implementation and QA baseline: `7db579a08ac33233fab603b42864ba6a5f476994`.
- Isolated QA clone: `/tmp/mcpfs-everyday-review-20261223`, branch `test/everyday-qa-20261223`. No edits to any implementation worker's tree.

## Baseline commands and results

Run from the isolated QA clone unless stated otherwise. Node `v26.13.0`, pnpm `10.34.9`.

| Command | Result |
| --- | --- |
| `pnpm install --offline --frozen-lockfile` | Environment/store miss: `ERR_PNPM_NO_OFFLINE_TARBALL`, missing `keystonedb@0.1.0`. Not a product failure. |
| `pnpm install --frozen-lockfile` | PASS; unchanged lockfile, registry dependency download only. |
| `pnpm --dir packages/mcpfs-server exec vitest run test/mcp/mcp-client.test.ts test/secrets.test.ts` | PASS, 2 files / 20 tests. |
| `pnpm typecheck` before typegen | Expected setup failure TS2688: missing generated `./.cloudflare/types`. |
| `pnpm types` | PASS; generated local ignored Worker declarations, no deployment. |
| `pnpm typecheck` after typegen | PASS. |
| `pnpm test` before independent tests | PASS, 47 files / 313 tests, 24.89s. Existing suite uses isolated local fixtures and temporary repositories. |
| `pnpm --dir packages/mcpfs-server exec vitest run test/mcp/everyday-readiness.qa.test.ts` on baseline | 8 PASS / 5 FAIL. Five new regressions reproduce persistent provider/user content; existing suite had not caught these cases. |

Raw execution logs are local ephemeral `/tmp/mcpfs-qa-baseline-{install,install-online,focused,types,typecheck,typecheck-after-types,test,regression}.log`; they contain synthetic/test information only and are not release artifacts.

## Confirmed baseline launch blocker: provider error retention

`packages/mcpfs-server/test/mcp/everyday-readiness.qa.test.ts` exercises the actual upstream client for HTTP and JSON-RPC errors, then the actual `runAuditedRpcCall` sink with captured SQL INSERT statements/bindings. No external network or persistent database is needed to demonstrate the exact values that would be persisted.

On `7db579a`, all five thrown-error cases persist the synthetic provider/user marker in `call_log.error_summary`:

1. HTTP 502 response body excerpt.
2. JSON-RPC error message.
3. Unknown `Error.message`.
4. `HttpError.message` and arbitrary `errorCode`.
5. Thrown non-Error string.

Evidence:

- `packages/mcpfs-server/src/mcp-client.ts:543–556`: HTTP body excerpt included in thrown error; `:588–589`: JSON-RPC provider message included in thrown error.
- `packages/mcpfs-server/src/account/repos.ts:104–115,149,190`: error text becomes the persistent summary; `:89`: 30-day retention.
- Successful responses and tool-level `isError` result blocks do not write output payloads (`repos.ts:136–145`). Absence of payload columns is insufficient when a metadata string can contain payload text.

### Independently reviewed remediation: APPROVED for the bounded sink

Candidate `dee74efaa2534d0cbb4c78b82624d43dccfd0e54` (parent exactly `7db579a`), cherry-picked only into the isolated QA clone as `f30625e`. Exactly three files: the error-summary sink, 37 dedicated tests, one existing expectation updated to the intentional new summary.

Static review: finite literal summaries only; allowlisted HTTP statuses and MCP error codes; fixed fallback for unknown codes/statuses/throws; no provider messages, `errorCode`, data or thrown-object stringification. Existing result/throw identity is preserved.

The **same unchanged independent test file** (SHA-256 `5e8276c9a37528781e6b629cbdc5f311e4d4a005318924af9c1ff42bd5d714b9`) went from baseline 5 FAIL / 8 PASS to candidate 13 PASS. Combined dedicated + independent run: 2 files / 50 PASS (`/tmp/mcpfs-qa-retention-candidate-focused.log`). Full `pnpm test`: 49 files / 363 PASS, 25.76s (`/tmp/mcpfs-qa-retention-candidate-test.log`).

First candidate `pnpm typecheck` found an independent-QA-only annotation issue: `RequestRedirect` is not a Worker ambient alias. Replaced that annotation with `RequestInit["redirect"]`, without changing assertions/runtime behavior. Final `pnpm typecheck` PASS and independent 13 tests PASS again (`/tmp/mcpfs-qa-retention-candidate-{typecheck-final,independent-final}.log`). This was a new test authoring issue, not a baseline or product regression.

A local sink fix does not approve historical logs, downstream storage or Google launch; no retrospective deletion is requested or performed.

## Generic forwarding and persistence review

Verified locally on `7db579a`:

- Configured synthetic `X-Goog-Api-Key`, `X-Goog-User-Project` and Authorization headers reach initialize, initialized notification and tools/call. JSON/SSE transport support is native.
- Redirects are manual and constrained to the configured origin; synthetic tests reject lookalike hosts, another host, HTTPS-to-HTTP, port changes and embedded URL credentials before a second request.
- `McpHttpClient.callTool` normalizes `content`, `structuredContent`, `isError`; it is not a byte-for-byte raw response and does not preserve arbitrary top-level metadata.
- `account-do.ts:331–502` applies registered-secret redaction before returning upstream results. This is credential scrubbing, not provider-content retention or attribution enforcement.
- `account-do.ts:2138` emits metadata-only invocation events (server/tool/status); `account/event-subscriptions.ts:1118–1134` recognizes the corresponding metadata-only shape. Other upstream event/resource channels are separate and not a claim that every possible event is metadata-only.
- `routes/api.ts:286–312` returns invocation results and records analytics metadata; no result-file write there.
- `crates/mcpfs/src/api/client/http.rs:610–632` forwards the RPC response bytes. `api/socket.rs:229–236,353–370` returns them over the local socket. No automatic result cache/file write in these inspected functions.
- Filesystem projection generates schemas/tool wrappers; ordinary invocation results are not automatically committed into generated server bindings. Caller-initiated workspace/skill writes are a distinct, persistent capability.
- Cloud code mode captures caller console output and returns result/logs (`codemode-runner.ts:1002–1018`), with secret scrubbing/output budgets. Consumers can preserve or discard source fields; ordinary structured-result unwrapping/truncation is not an attribution guarantee.

Not established by this repository review: consuming harness/session transcripts, tool-result files, backups, model-provider retention, training policy, live Google authentication/OAuth refresh, commercial eligibility or attribution rendering. These remain separate launch gates. Google remains disconnected, unprobed and not launch-approved.

## Groceries candidate review

Candidate `810f70408bb729e36228609ae3b834bb78111f2b`, cherry-picked only into QA as `20abc2c`. Reviewed all product source, package scripts, local bootstrap, README and lock structure. Exactly 14 new files under `integrations/groceries`; no root dependency, auth/UI/Rust/production wiring. SDK `1.32.3`, fixed-host GET-only provider client, four tools, stateless Streamable HTTP SDK transport, loopback-only local bootstrap. No generic request/write escape hatch.

Lock v3 contains registry.npmjs.org resolutions only, no link/git/file dependencies; optional `fsevents` is the only package marked with an install script. `npm ci --ignore-scripts` PASS, audit reported zero vulnerabilities; `npm run typecheck` PASS. These are subtree commands, not root dependency changes.

Independent `integrations/groceries/test/qa.test.ts` adds 56 synthetic cases. First candidate `npm test`: **93 PASS / 2 FAIL** across 4 files (39 existing + 56 independent), 421ms. Raw logs: `/tmp/mcpfs-qa-groceries-{install,typecheck-first,test-first}.log`.

Confirmed new failures in the Retry-After parser:

- Headers `-1` and `1.5` are accepted by permissive JavaScript `Date.parse` as historical dates, returning a 1-second pause instead of the documented conservative 60-second malformed-header fallback.
- Added a 57th independent invariant case: header `1` followed by 308 zeros parses as finite seconds but multiplying by 1000 overflows to Infinity. The provider budget becomes indefinitely blocked and JSON `retryAfterSeconds` becomes null. Assertion requires only a finite positive numeric delay, not a particular cap/fallback. Independent rerun: 54 PASS / 3 FAIL (`/tmp/mcpfs-qa-groceries-overflow-repro.log`).

### Retry-After remediation independently APPROVED

Candidate `e7966c8188d19142b62107d14f658b08144cb1cc`, imported only into QA as `2cff505`. Reviewed exact two-file diff: the parser now accepts only the three HTTP-date productions with canonical date/weekday round-trip, or integer delta-seconds with safe integer delay/deadline guards. Other inputs use the conservative fallback. Fixed-date and finite-output behavior remains shared across provider tools.

The **same unchanged 57-case independent file**, SHA-256 `78af36884cfc084c216fdd7c56f22a2f94596b73eed0968651c5562596314106` before/after, now passes **57/57**, including all three discovered failures. Full subtree `npm test`: **113/113 PASS** (56 implementation + 57 independent), 4 files, 409ms. `npm run typecheck`: PASS. Logs `/tmp/mcpfs-qa-groceries-retryfix-{test,typecheck,independent}.log`. Assertions are not relaxed. No product source was edited by QA.

Other independent cases pass:

- Real SDK Client + StreamableHTTPClientTransport exchanges actual HTTP Request/Response messages against Hono: initialize, notification, list, call, normalized product result. No external network/listener.
- Exactly four read-only tool annotations; unknown generic/write-style tool fails without upstream work.
- Invalid country aliases/outside countries, malformed barcode/date/range, unsafe IDs, pagination limits and unknown input fields fail before upstream work. All 28 accepted countries exactly match GB + EU27.
- Fixed GET origin/path/query, explicit date/barcode/size filters, `items` pagination, independent mixed/unknown response-country exclusion, truthful upstream total and historical-price/ODbL caveats.
- Detail/proof unknown/wrong-country suppression; mismatched IDs/barcode and malformed upstream schemas fail closed.
- Zero price, false discount and nullable currency/date/unit/regular-price semantics remain distinct. Missing product data remains not-found with allergen caveat.
- Owner/image/OCR/receipt-total extras are stripped, no image subrequest; 404 differs from provider failure, malformed JSON/HTML errors do not echo bodies or retry.
- Delta-seconds/valid HTTP-date backoff shared across fresh HTTP requests and all three price/proof tools; facts have a separate budget; concurrent provider requests reject even after the time gap elapses; 503 Retry-After honored.
- 8-second stalled-header/body timeout aborts; declared and streamed 256 KiB caps cancel; incoming 16 KiB body cap; forged Host and cross-origin requests reject.

Residual limits are explicit in product docs: budgets are per app/process/isolate, not global distributed/per-egress-IP enforcement; creating multiple processes/isolates/restarting can reset them. Local-only delivery is not approval for public production exposure. Missing country proof data suppresses rather than guesses.

## Independent source/attribution extraction evidence

Added two bounded synthetic tests to `packages/mcpfs-server/test/mcp/everyday-readiness.qa.test.ts` without product changes. Fixture has `structuredContent.routes[].duration` plus a source marker **only in companion `content`**.

1. Transpile/evaluate the actual generated `client.ts` from `projectCodeMode` in an isolated VM. Synthetic process configuration and injected fetch only; imported Node modules are inert stubs (no real environment, socket, filesystem or network access). Actual `callMCPToolRaw` returns both channels and retains the marker; actual `callMCPTool` returns only structured data, losing it.
2. Actual `McpHttpClient.callTool` preserves both fixture channels; actual code-mode `unwrapMcpToolCallResult` returns structuredContent alone and loses the marker.

Exact paths on shared baseline:

- `projection/projector.ts:794–816`: generated normalized raw helper keeps content + structuredContent.
- `projection/projector.ts:980–994`: convenience helper calls raw, then prefers structuredContent.
- `projection/projector.ts:1030,1049`: generated ordinary wrappers import/call that convenience helper.
- `codemode-runner.ts:1084,1156–1162`: dispatch calls the unwrap helper, which prefers structuredContent.

This is the designed generic structured-value extraction contract, not a newly introduced groceries regression. For Google it is a separate launch gate: a consumer must preserve/render required companion source attribution, not merely assume the typed wrapper does so. No output shapes/contracts were redesigned. Terms may allow narrowly purpose-limited Grounded Output; this report does not claim all persistence is forbidden.

`pnpm --dir packages/mcpfs-server exec vitest run test/mcp/everyday-readiness.qa.test.ts`: **15 PASS** (13 unchanged forwarding/retention + 2 extraction-evidence tests), `/tmp/mcpfs-qa-attribution-focused-final.log`. `pnpm typecheck`: PASS (`/tmp/mcpfs-qa-attribution-typecheck.log`). Initial isolated-VM test harness omitted an inert require stub; corrected only the harness and reran. No product failure hidden or assertions weakened.

## Maps documentation review: APPROVED readiness documentation, not launch

Reviewed and locally cherry-picked docs-only commits `a180b1e9bcb0a2ee380fb951bd41e2a8cd9ca80d`, `4a9b1ccdf91f1990c9c5af6edb80bbb76fdc9f98`, `0f63f46e7a7e22a19747ffbe8a081108f6a17129`. Exactly three files under `docs/google-maps`, no runtime changes.

`bun test docs/google-maps/readiness.test.ts`: **10 PASS / 0 FAIL**, 109 assertions (`/tmp/mcpfs-qa-maps-readiness.log`). All upstream responses and keys are synthetic. The shell-stdin test defines a lexical fake `mcpfs` function: it does not run the real CLI or register/discover a server.

Inert disabled/non-live config and docs correctly distinguish native forwarding from connection, documentation intentions from runtime spending controls, existing catalog presence from launch approval, ordinary-wrapper attribution loss from raw-helper limitations, UK versus EEA billing-address terms, and local versus downstream retention. No Google call, actual config import, connection or paid probe was performed. Google remains blocked on external retention, end-to-end attribution and owner/commercial gates.

New README-only delta `4594e94245c62ce7b39702e996b93a1590082eb6` independently **APPROVED**: reviewed only its 12 insertions / 7 deletions against the previously approved docs. Correctly distinguishes docs scope from a separate catalog warning and locally integrated code from installed/deployed code, historical cleanup or Maps approval. Imported into QA as `7e1f9b4`; reran the same 10 checks / 109 assertions PASS (`/tmp/mcpfs-qa-maps-delta4594.log`). Docs may freeze without reopening the three prior approved commits.

## Catalog preview-warning delta: independently APPROVED

Explicitly fetched separate `/tmp/mcpfs-google-maps-catalog-warning-20261223`, branch `fix/google-maps-catalog-warning-20261223`; verified commit `70939cc1bc6a10be275e19a664392befafdeed08`, exact parent `7db579a`. Exactly two files: one description string in `account/catalog/apps-catalog.ts` plus a serialized-catalog regression test. All tuple fields including OAuth label/URL/discoverability are unchanged. The leading warning names unverified preview, OAuth setup, attribution and retention review; it is informational, not a visibility gate or verified connection.

Imported into QA as `3d0eb78`; `pnpm --dir packages/mcpfs-server exec vitest run test/apps-web.test.ts test/google-maps-catalog-warning.test.ts`: **20/20 PASS**. `pnpm typecheck`: PASS. Logs `/tmp/mcpfs-qa-catalog-warning-{focused,typecheck}.log`.

## Final groceries hardening: independently APPROVED

Fetched exact lead branch and resolved test-only overflow delta `0800f3377e50a97bd123e461f00dec6ccd619363`: a single provider-test table entry, no product changes. Then reviewed final source hardening `5dfab756030401e9e2de6270b55f5155b41d3906`: exactly `groceries.ts`, its implementation-owned test file and README (41 insertions / 3 deletions). Imported into QA as `05e14db` and `8a63dc1` respectively.

The implementation now verifies response page/size/item bounds, requested barcode/date constraints for retained country-scoped rows, and consistency between embedded proof ID and proof_id. Null dates remain unknown without date bounds and fail closed when a requested bound cannot be established; zero-padded barcode equivalence is preserved. No new request/join/write capability or root product changes.

First rerun with the SAME 57 independent cases (unchanged SHA-256 above) passed **122/122** (65 implementation + 57 independent) plus subtree typecheck. Logs `/tmp/mcpfs-qa-groceries-hardening-{test-first,typecheck-first}.log`.

Added **13 disjoint protocol-level hardening cases**, without weakening/modifying the existing 57: wrong returned page/size, excessive items, wrong/missing barcode, lower/upper date violations, null date with either bound, embedded proof mismatch in detail/search, preservation of null date without bounds, and canonical zero-padding/inclusive endpoint acceptance. These exercise actual tools/call, not only direct service methods. Final independent groceries count: **70 cases**.

README's proof-detail validation is lead-reported public unauthenticated evidence, not an independent QA live call. QA made no duplicate public probes and fetched no receipt images.

## FINAL reviewer verdict and combined commands

**APPROVE** the reviewed local groceries implementation + Retry-After/hardening deltas, bounded audit-retention sink fix, Maps readiness documentation and informative catalog warning. No unresolved failure in this reviewed code scope. Historical red baselines above are preserved as evidence of bugs found and fixed, not current failures.

Executed in isolated QA clone after all reviewed deltas:

| Exact command | Final result |
| --- | --- |
| `pnpm test` | **50 files / 366 PASS**, 24.53s; `/tmp/mcpfs-qa-final-core-test.log` |
| `pnpm typecheck` | **PASS**; `/tmp/mcpfs-qa-final-core-typecheck.log` |
| `cd integrations/groceries && npm run typecheck` | **PASS**; `/tmp/mcpfs-qa-final-groceries-typecheck.log` |
| `cd integrations/groceries && npm test` | **4 files / 135 PASS** (65 implementation + 70 independent), 597ms; `/tmp/mcpfs-qa-final-groceries-test.log` |
| `bun test docs/google-maps/readiness.test.ts` | **10 PASS**, 109 assertions; `/tmp/mcpfs-qa-final-maps.log` |

**Readiness boundaries remain:** groceries is local-only and not a production/public deployment approval; in-memory budgets are not globally distributed. Google remains disconnected, unprobed and not launch-approved: consuming-host/model retention, attribution preservation/rendering, applicable commercial terms and explicit paid-feature controls still require review/authorization. Informative catalog text does not enforce those gates. No claim of installation/deployment, release, global API quota enforcement or historical-log cleanup.

Active main remains untouched at `988575b86656bead6a223d96aacdc3fb60d1806b`. QA used no credentials or provider requests and made no product-code edits; candidates were cherry-picked only into the isolated review clone. No push or deployment. Rust/formal/live end-to-end release gates were not rerun for this bounded TypeScript/docs/subtree review; the checks above are the exact executed gates.
