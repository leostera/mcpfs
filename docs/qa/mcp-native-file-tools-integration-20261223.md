# Skills/workspaces MCP integration acceptance — 2026-12-23

## Delivered code and compatibility

The authenticated `/mcp` endpoint now discovers and calls **16 native file tools**:

- `mcpfs_skills_{list,read,history,write,delete,import}`.
- `mcpfs_workspaces_{list,create,delete,tree,read,history,write,delete_file,import,export}`.

All **11 legacy self-MCP tools** remain: the catalog has exactly 27 unique names. Existing repository operations and parsers remain the domain authority; this increment adds an MCP facade, not new storage/Git behavior. Reads/lists enforce skill/workspace scopes; any scoped session is denied administrative mutations. List/create omit Git credentials; explicit unscoped export is deliberately sensitive. Scoped skill lists authorize repository paths rather than author-controlled display names, filter nested files and suppress repository-wide commit messages. Delete preserves explicit directory markers, including not deleting a file addressed as a directory.

Worktree: `/Users/leostera/Developer/github.com/leostera/mcpfs/feat-mcp-skills-workspaces-integration`, branch `feat/mcp-skills-workspaces-integration`. Exact starting base was accepted NEXT `1b14092f47579d8cf9622e47406ca3de9ed3700e`; historical `6ed6aa0281b4b1ce28cfa54320b0b588f68956e1` and the accepted NEXT branch/worktree are preserved unchanged.

## Exact reviewed inputs

| Original commit | Integration import | Scope / independent review |
| --- | --- | --- |
| `642ca3c19ef731befbff187dc21ff0121b329141` | `4fd5852` | Production facade, discovery/dispatch and 27 initial focused cases; independently reviewed by integrator and protocol QA. |
| `7c117de05ad6ec120b8800a9e1a03cf380a63453` | `61e170e` | Directory deletion marker parity and two regressions; independently approved. |
| `3a7c31c950aa1ad484a312beac0ca9692c6f2ce0` | `80de5d5` | Initial independent 12-case protocol file. Its rebased counterpart `d2150408e562d26e3efbf4d9ac6a4fef3442d597` was verified byte-identical, not duplicated. |
| `fe624c2b63dd3d61f44590853e9b5027af8871bd`, `12f6cac1216c6dfe5031eec105275dcdbfe1212a` | `d45c130`, `416c2d7` | Independent directory parity/file-as-directory regression; final QA suite is 13 cases. |
| `a5fd96d98ff34ae76b0f4d2c889d15cc0d158b96`, `481980e7cd8bda41b1114ef40e461c4563cf0f55` | `ce03e12`, `c5f35aa` | Independent approval and corrected symlink/typecheck provenance, new report only. |
| `1a008b8ac4beab585c10264a96b620f9a177dac1` | Same | Integrator's two native-client interoperability cases, separately reviewed and approved by QA; unchanged at integration. |
| `5864c05e7c0274e3ae13a2951bd680b5736e0064` | `ed3fac0` | Existing live-Worker conformance expectation updated to strict 27 total/unique names plus independent literal 11 legacy and 16 native names. QA approved the exact delta and ran all 15 conformance cases successfully, zero skips/retries. |

All transfers between workers were local Git fetches of exact objects. Production source bytes were verified identical to reviewed `7c117de`; the later conformance delta is test-only. Original Maps, groceries, accepted evidence and offline-runner files are unchanged from accepted NEXT.

## Final code acceptance

**Exact checked code HEAD:** `ed3fac0ff63b1c491ccc99f10627e54733409c02`.

```sh
node scripts/offline-acceptance.mjs
```

**PASS, exit 0; clean before and after on the integration branch.** Raw local log: `/tmp/mcpfs-mcp-exposure-final-acceptance-green.log`.

| Scope | Observed result |
| --- | --- |
| Acceptance contracts + independent process QA | **61 PASS**, no skips/todo |
| Root Worker and web typechecks | **Both PASS** |
| Full root suite, including live local Worker/Spock conformance | **54 files / 426 PASS**, no skips |
| Separate groceries typecheck | **PASS** |
| Separate groceries tests | **5 files / 155 PASS** |
| Maps offline readiness | **10 PASS**, 109 assertions |

Before that full run: integrated native facade + protocol QA + native-client interoperability passed **3 files / 44 cases**; independent QA's focused regression bundle passed **7 files / 94 cases**. The native-client file was separately reviewed and run **2/2 PASS** without a broad rerun (`/tmp/mcpfs-builtins-interop-independent-review.log`). Isolated complete conformance was independently **15/15 PASS** (`/tmp/mcpfs-builtins-conformance-catalog-independent.log`).

This report is the only subsequent tree change. Source, tests, scripts, configuration, lockfiles and all other content must be verified byte-identical to the checked code HEAD before landing. Per the user's workflow, a report-only commit does not require another full-suite run. The final handoff records its final landing SHA and remote readback; it must not relabel this code acceptance as execution on a different commit.

## Red evidence retained and addressed

- Native-client integration tests first failed **2/2** at the unchanged accepted base because discovery/calls lacked the tool families; the same file passes after implementation (`/tmp/mcpfs-mcp-exposure-client-baseline-red.log`). Independent protocol QA separately reproduced missing-family failures before integration.
- The first full combined acceptance at clean `ce03e12cc54c7f4195880ada4f892b55ed2ff5df` returned **1**: **425 root PASS / 1 FAIL**, with all other gates passing. The live-Worker catalog assertion still expected 11 instead of 27 (`/tmp/mcpfs-mcp-exposure-final-acceptance.log`). Exact correction `5864c05` strengthens that assertion with unique counts and both literal name sets; no production changes, filters, skipped cases, timeout relaxation or automatic retries. The subsequent complete clean acceptance above passed 426/426.
- QA's earlier TS2589 observation occurred with symlinked dependency/generated-type trees that can introduce cross-checkout identities; it was not an established product-baseline failure. Locally copied trees pass both full typechecks; no diagnostic was waived. See [independent protocol evidence](mcp-builtins-protocol-20261223.md).

## Main integration and push boundary

Inventory found canonical local main clean at `988575b86656bead6a223d96aacdc3fb60d1806b`, with freshly fetched remote main `7db579a08ac33233fab603b42864ba6a5f476994`. Accepted NEXT is 25 commits ahead of that remote and contains it as an ancestor, so basing the new increment on NEXT preserves all previously accepted changes and supports an ordinary fast-forward of main.

Read-only GitHub inspection confirmed owned repository `leostera/mcpfs`, default branch `main`, push authority and no branch protection at inspection. The only visible workflow releases on `v*` tags/manual dispatch; repository hooks were empty, main had no deployment checks/statuses, and recent deployments referenced release tags. No actual main-push deployment coupling was evidenced. Landing uses a fresh fetch/ancestry/cleanliness check, `merge --ff-only`, and a normal explicit main push with tag following disabled. No PR, force-push, hook bypass or protection modification is authorized or needed.

## Limits and separate follow-up

Actual runtime: Node `v26.13.0`, Bun `1.4.4`. Dependencies/generated types were copied locally from the accepted worktree; no installation/download was performed. Protocol and native-client CRUD use the real Worker `/mcp` route with disposable in-memory account persistence. Import/export are dispatch-only fixture calls; there are no provider or live Artifacts operations. Live local conformance additionally validates the real dev Worker catalog and existing flows, not a production deployment.

No user data, provider connection, real credential, billing setting, device installation or deployment was changed by this increment. A main code push is not release/deployment/provider approval. Existing Google external launch gates remain separate. Broader Rust/Loom/Clippy/formal-proof/SemGuard/site/release gates are outside this TypeScript-only increment.

QA also identified pre-existing REST/resource skill selection that uses display names. Those unchanged surfaces were not fixed or independently accepted here; they remain a distinct follow-up, not a claim that the new facade review audited every old endpoint.
