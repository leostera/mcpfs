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

## Groceries and Maps candidate review

Pending implementation commits and independent protocol/adversarial execution. Reserved groceries test path: `integrations/groceries/test/qa.test.ts`.

Maps draft reviewed read-only: inert disabled/non-live config and docs correctly distinguish native forwarding from connection, documentation intentions from runtime spending controls, ordinary wrapper attribution loss from raw-helper limitations, UK versus EEA billing-address terms, and local versus downstream retention. No import, connection or paid probe was performed.
