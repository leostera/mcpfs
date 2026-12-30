# Connect All consent and OpenAPI connectors

**Status: design spike / proposed, not implemented or launch-approved.** Reviewed against `origin/main` at `d3b9efd5aa798997a2ff9d0973aebfb8c2679cbf` on 2026-12-30. This document changes no runtime, UI, deployment, credentials, or Google project settings. It is deliberately the requested exploration document, not an accepted RFD. Before implementation, agree the security-contract changes below and model them alongside the existing Spock OAuth specification.

## Recommendation

1. **Yes: Google can authorize multiple read presets in one provider round-trip.** Request the union of the selected presets' exact registered scopes. Consent can contain multiple screens/checkboxes and users can approve only some permissions. Call this **Connect read services**, not “approve everything in one click.” Keep the individual-service path as the least-privilege default alternative.
2. Store **one encrypted grant per connected provider identity/client/consent group**, referenced by independently enabled preset connections. Do not copy a broad token into eight server rows or pretend those copies are independent grants. Actual token scopes determine capability coverage; locally approved bindings determine which tools may execute.
3. **Do not enable `include_granted_scopes=true` unconditionally.** It is not needed to send multiple scopes in one request. It can roll earlier write permissions into a “read” connection. Start with an explicit selected-read union and no automatic inclusion of prior grants; offer consolidated incremental authorization only with clear disclosure and verified identity. This choice reduces widening but cannot retroactively narrow already-issued Google credentials.
4. Build **curated, named-operation OpenAPI connectors**, then an account-owned, admin-gated import path. “Any OAuth service with OpenAPI” is a useful direction, not a safe compatibility promise: specs do not provide client registration, complete OAuth behavior, accurate schemas, or permission to use an API.
5. For UK property data, prefer an existing official hosted MCP where available. PropertyData publishes one [S6]; this is not evidence of an OpenRent API or of OpenRent inventory coverage. OpenRent-specific API facts remain outside this spike pending the separate investigation.

## What exists today

Paths in this section are under `packages/mcpfs-server/src/` unless indicated otherwise. These are source observations, not claims of newly executed runtime tests.

| Component | Current contract and design consequence |
| --- | --- |
| [`connectors/google/preset.ts`](../packages/mcpfs-server/src/connectors/google/preset.ts), `google/*.ts` | Eight read presets and seven opt-in write presets; each has exactly one scope, a canonical API origin/host, PKCE, and Google authorization/token URLs. Offline access and `prompt=consent select_account` are configured. There is no `include_granted_scopes` setting today. |
| [`connectors/google-consent.ts`](../packages/mcpfs-server/src/connectors/google-consent.ts) | `requiredGoogleScope` derives consent from the registered template, not alias or editable stored scopes. It rejects templates with more than one scope. A bundle must not change the per-preset requirement to a union. |
| [`connectors/config.ts`](../packages/mcpfs-server/src/connectors/config.ts), [`connectors/registry.ts`](../packages/mcpfs-server/src/connectors/registry.ts) | Fixed presets load canonical config even for historic rows. Build rejects endpoint/scope/header/custom-tool overrides. Fixed runtime requires an account-resolved token with the required scope, ignores configured auth headers, and exposes only named tools. Ordinary custom connectors instead acquire an automatic `request` tool. An OpenAPI connector cannot inherit that escape hatch. |
| [`connectors/oauth.ts`](../packages/mcpfs-server/src/connectors/oauth.ts) | Authorization URL clamps fixed presets to their one registered scope. Token scope is parsed as case-sensitive space-delimited tokens. Explicit empty/malformed scope produces no evidence. On code exchange, **omitted scope currently inherits the one scope recorded when this flow opened**; on refresh it inherits previous scopes. A bulk flow must not infer that all requested checkboxes were approved. |
| [`account/oauth-apps.ts`](../packages/mcpfs-server/src/account/oauth-apps.ts) | OAuth apps store client configuration, not user grants. Connections match explicitly, by provider, or by endpoints; ambiguous app selection must remain explicit. `connected` also checks consent evidence, stored ready status and grant presence. |
| [`account/oauth-app-connect.ts`](../packages/mcpfs-server/src/account/oauth-app-connect.ts) | `startOAuthAppConnectBatch` queues disconnected connectable targets, excludes writes unless explicitly targeted, and stages **one target at a time**. Successful callbacks advance to another authorization; failure stops with partial progress. It has batch CAS, in-flight coalescing and terminal redirect replay. It can include remote MCP/custom targets, not just fixed Google presets. |
| [`account/oauth-flow.ts`](../packages/mcpfs-server/src/account/oauth-flow.ts), [`account-do.ts`](../packages/mcpfs-server/src/account-do.ts) | Pending configs are separate from active rows. Flow opening records `requested_google_scope`. Callback exchanges a candidate, rejects missing consent without replacing the previous working grant, encrypts secrets, arms refresh and follow-up sync before commit. Refresh is deduplicated by server/generation, checks target binding and CAS before replacing a grant. |
| [`account/store.ts`](../packages/mcpfs-server/src/account/store.ts) | `servers` owns `oauth_grant_enc`, `oauth_client_enc`, `oauth_generation`, `oauth_verified_scope`, expiry and app ID. Projection/catalog readiness uses a scope marker written with the grant; old unproven rows remain blocked. `oauth_flows` is currently single-server/single-requested-scope. |
| [`routes/auth.ts`](../packages/mcpfs-server/src/routes/auth.ts), [`mcp-oauth.ts`](../packages/mcpfs-server/src/mcp-oauth.ts) | Sealed state binds account, server, flow, nonce and expiry; callback checks account subdomain and browser cookie. Wrong cookies cannot mutate; absent-cookie replay can only retrieve a previously completed outcome. PKCE and redeem-once/idempotent terminal outcomes remain requirements. Remote MCP has a distinct discovery/resource flow. |
| [`connectors/http.ts`](../packages/mcpfs-server/src/connectors/http.ts) | Public HTTPS URL validation, host checks, protected auth headers and manual redirects exist. Fixed presets refuse redirects. Generic responses are read fully before formatting; the 500,000-character / 600,000-byte raw formatting truncation is **not an ingestion memory limit**. Host-string rejection is not proof of public DNS resolution or rebinding protection. |
| `account-do.ts::queryToolCatalog` | Account-local search/describe already honors allowed servers and effective auth readiness. Reuse this discovery model rather than sending an entire imported API to a model. |

The existing [Google design](google-first-party.md) and [OAuth app API](api/oauth-apps.md) remain accurate for the implemented sequential/single-scope path. This proposal does not silently reinterpret existing Connect All behavior.

## A. One Google authorization, multiple preset bindings

### Provider facts versus product promises

Google's authorization endpoint accepts a space-delimited list of scopes [S1]. Its granular permissions flow can return a subset; check the **token response** rather than the requested list, callback URL, client configuration, or prior UI state [S1, S2]. A broader Google scope is not automatically equivalent to the exact scope our preset requires: keep literal set membership unless a reviewed provider adapter defines equivalence.

Google incremental authorization with `include_granted_scopes=true` can produce a combined grant covering previous approvals to the **API project**, including approvals through different clients. Revoking it is not per-preset revocation: Google's documentation warns that project scopes and issued access/refresh tokens across its clients can be invalidated [S1]. Separate client IDs inside the same project are not a reliable revocation-isolation boundary.

Generalization is provider-specific. Only combine targets with the same issuer/authorization server, actual client identity, compatible callback/token-auth/PKCE policy, verified provider user, and compatible resource/audience. A shared OAuth app label alone does not prove this. Do not merge Google REST presets with Maps/Workspace remote MCP grants, other providers, custom scope overrides, different OAuth clients, or resource-specific token audiences. Others retain the existing sequential flow until their adapters declare aggregation support.

### User flow and copy

Keep the page's current information architecture; the following is proposed copy/behavior, not a UI change in this branch.

- Primary bulk action: **Connect read services**. Preview the selected service names, their permission purpose and scope details. Explicitly say: “One Google sign-in for these read services. You can decline individual permissions. Sending and editing stay off.” No write preset can be added through this action's payload.
- Alternative: **Choose services** / **Connect just this service**. Do not require mailbox or contacts access to read one document. A privacy-preserving deployment can make selection the default and bulk selection secondary.
- Already-connected rows are skipped without widening or migrating their grants. Preview says, for example, “3 already connected; request access for 5.” Multiple aliases for one preset share one requested scope but keep distinct connection identities.
- Identify the Google account for the new group. For the consolidated path, request the reviewed identity scopes `openid email` in addition to the service union, with an OIDC nonce; explain “Identify the Google account you connect.” These are **new explicit bundle permissions**, not additions to every existing service preset. Validate the ID token with a maintained OIDC library (signature, pinned issuer, audience, expiry, nonce and applicable presenter checks); do not merely decode it or use an email string as identity [S5]. Keep `sub` as identity and email only as an encrypted display label.
- Successful partial result: **“Connected Docs and Calendar. Gmail was not approved.”** Missing rows have **Approve Gmail access**; do not reopen Google automatically or nag after refusal [S2]. Existing connections not replaced remain labelled as using their earlier approval.
- Failed candidate: **“Sign-in did not finish. Your existing connections are unchanged.”** Offer retry; no token request or state transition is retried merely by refreshing the summary page.
- Explicit consolidated-incremental option, if added later: “Reuse permissions previously approved for this Google app. This may include sending or editing access. mcpfs will still enable only the services selected here.” Never imply that its token itself is read-only.
- An access-only response is shown as **Connected until expiry — sign in again for background access**. Missing refresh credentials must not appear as indefinitely ready.

One round-trip does not promise one consent page. Google identity and service consent may have separate screens; Workspace/admin policy, app verification and account selection can add steps [S1, S2].

### Storage model

Introduce additive account-DO tables and domain types. Proposed names are illustrative contracts, not a migration implemented here.

| Entity | Owned facts |
| --- | --- |
| `oauth_grants` | Opaque `grant_id`; provider/issuer; explicit `oauth_app_id` and client revision/identity binding; opaque provider-subject reference; authorization `generation`; `token_revision`; lifecycle (`active`, `needs_sign_in`, `revoking`, `revoked`); expiry and refresh scheduling metadata; **one** encrypted token envelope. The envelope contains access/refresh credentials, verified subject/display label and actual verified granted-scope set with evidence source/time. Encryption associated data binds account + grant ID + purpose, never a portable raw token blob. |
| `server_oauth_bindings` | Account-local immutable server identity (not reusable name alone), registered preset ID and contract version, grant ID, expected grant generation, approved target/access mode, binding revision, and current verified grant revision/required-scope proof. One active binding per server; many servers may reference one grant. Writes require their own explicit approval record and separate grant group. |
| `oauth_consent_flows` + target rows | Opaque flow ID/hash; state/cookie/PKCE lifecycle; pinned issuer/endpoints/callback and client revision; registered bundle version; exact deduplicated `requested_scopes`; identity nonce; optional expected subject; target identities/preset versions/generations and desired bindings; previous binding revisions; selected mode; expiry; terminal outcome. Requested scopes and verified granted scopes are different types. |
| readiness projection | Non-secret scope proof/status associated with **grant ID + generation + token revision + binding revision**. Publish this with bindings atomically; invalidate it atomically on scope loss/revocation. Do not reuse a stale singleton `oauth_verified_scope` without its grant/version link. Tokens and provider identity stay out of Artifacts, generated modules and catalog search. |

Readiness for preset `p` requires all of:

```text
binding is explicitly enabled for this server and p's current registered contract
AND binding's account/client/identity/generation matches the live grant
AND requiredScopes(p) ⊆ verifiedGrantedScopes(the selected live grant)
AND grant is active and usable (refresh due tokens before dispatch)
AND ordinary server/catalog readiness conditions hold
```

A grant may physically have more authority than the binding. That does not enable unselected tools or write presets. A write preset that happens to use an already-granted scope (e.g. several presets use `drive.file`) **still needs its own explicit activation/approval**. Coverage is necessary, not sufficient. Grants with different tokens cannot contribute fragments of scopes to satisfy a single request that needs one token containing them all.

Do not create a “Google app token” shared across every account. The OAuth app is client configuration; the account-owned grant is a specific user's authorization. Do not deduplicate users by email, endpoint host, app display name, or bearer-token equality.

### Exact initial flow

1. Authenticated account action creates a **read bundle** from selected fixed Google read preset IDs. Resolve client explicitly; reject ambiguity. Recompute the exact allowed union server-side from registered presets, never accept caller-supplied scopes/hosts. Initial release caps the bundle at the eight current read presets. Skip ready targets; do not create bindings merely because a returned token covers them.
2. Stage one consent flow and all target snapshots durably, leaving active grants/bindings unchanged. Reserve a monotonically newer consent generation for affected targets, including not-yet-created names, so delete/recreate and competing flows cannot inherit earlier authority. Bind the selected OAuth app/client revision and exact callback origin. Fail before network if app/config/target no longer matches.
3. Open using existing account/subdomain, sealed-state, cookie rebinding, TTL and PKCE protections, extended to bind the bundle flow identity. Build a **dedicated bundle authorization request**, not a mutable `StoredConnectorConfig` for a service. Set `response_type=code`, exact client/callback/state, S256 challenge, `access_type=offline`, account selection/consent prompt, OIDC nonce, and `scope=openid email + selected read union`. Default `include_granted_scopes=false` (or omit); no generic authorization-param overrides. Do not use `requiredGoogleScope` to clamp this bundle to its first preset.
4. Callback validates the same browser/account/state/nonce and single-use flow rules before one code exchange against the pinned token endpoint. Recheck flow/target/client binding after awaited work. Parse token response with explicit evidence, expected token type, bounded token fields and valid expiry metadata; do not treat absent/invalid Google expiry as an indefinitely usable token. Preserve any provider-reported refresh-token expiry as a scheduling/reconnect deadline. For a **new multi-scope grant**, require a valid explicit token `scope` set. Absent, empty or malformed scope does not prove that all selected services were granted: fail closed and preserve prior bindings. Do not use callback `scope` or all-requested inference as a fallback. An adapter can add independently verified scope evidence later, but not guess it.
5. Verify identity [S5]. For a reconnect with a known expected subject, a different subject is an account-switch result requiring a new explicit user action, not a silent replacement. For legacy targets with unknown subject, bulk **replacement** is excluded: preserve them and offer a separately confirmed new account/group. Newly unconnected targets can bind to the verified new subject. Never splice an old account's refresh token into the candidate.
6. Classify each selected target against the candidate's actual scope set. Persist a candidate grant only if at least one eligible target can use it. Extra returned scopes remain recorded as actual token authority and disclosed; they do not authorize additional bindings. A strict least-privilege mode can reject a token with extra service scopes instead. If no targets are satisfied, record `missing_permissions`, do not publish the candidate.
7. Arm grant refresh and write-ahead follow-up sync using existing durability machinery **before** publishing usable state. In one transaction, CAS all captured target/client/binding revisions, commit the encrypted grant, create/update covered selected bindings and matching proof markers, and record the terminal result. Ineligible targets keep prior working bindings or remain disconnected. A revision conflict rejects the entire candidate publication; it is not permission to silently re-plan the selected targets. Arm failure or transactional failure leaves the previous live state intact.
8. Sync projects only the allowed tools. Return per-target `connected`, `already_connected`, `not_approved`, `unchanged_previous_connection`, or `conflict`, plus a durable flow summary. Terminal replay returns the same outcome without exchanging or committing again. A post-commit projection failure is `sync_pending`, not failed consent; durable follow-up sync recovers it.

**Concrete example:** A new Docs + Calendar bundle requests identity plus `documents.readonly` and `calendar.readonly`. Google returns identity plus only `documents.readonly`. Store grant G with that set, enable the selected Docs binding, leave Calendar disconnected, and display one missing-permission action. Do not fail the usable Docs permission, pretend Calendar is ready, or request Calendar again without a click.

### Incremental authorization and retry

Two different operations must not be conflated:

- **Default selected-union consent:** another user-initiated approval can request only missing read targets without touching successful bindings. It creates another independently stored grant if necessary. This is a further approval but does not implicitly merge old Google project scopes.
- **Consolidated incremental consent (later, explicit):** with the same verified subject/client, `include_granted_scopes=true` requests missing scopes and can return a wider combined token. Validate its explicit scope response and replace/rebind only selected compatible read bindings with generation CAS. Never compute the new set as `old ∪ requested`; the new token response is authoritative. Preserve old bindings until a usable candidate commits. Explain pre-existing write authority; do not automatically attach any write binding to this group.

One grant per consent group is not a promise of exactly one grant per Google user forever. Keeping an old narrow grant alongside a partial new grant is safer than losing working access or inventing scope coverage. Convergence to one consolidated read grant is an explicit migration choice.

### Refresh, concurrency and disconnection

- Schedule/deduplicate refresh by **grant ID + authorization generation**, not by every bound server. A token revision CAS serializes rotation. Recheck client revision, grant lifecycle, bindings and generation around awaited operations. Newer consent/disconnect always wins over an old refresh. Two simultaneous authorization attempts for overlapping targets cannot both publish using the same captured revisions; the loser reports conflict.
- A successful refresh with explicit scope replaces the grant's verified set; **do not union it with old scopes**. Atomically downgrade only bindings missing required scopes and update all proof revisions. An explicit empty/malformed scope proves no service coverage. Omitted refresh scope may inherit the last **verified set from the same refresh-token lineage**, not the current requested set or a legacy unknown set, consistent with existing refresh behavior [S7].
- Retain a refresh token when the **same grant's refresh response** omits a replacement. Persist rotation once; never fork refresh-token copies across servers. A new authorization response without a refresh token does not borrow one from another grant, account or previous attempt. Initially treat it as access-only until expiry; future reuse needs separately proven same-subject/client/lineage coverage.
- Terminal refusal (`invalid_grant`/invalid credentials under the provider adapter) marks this grant's dependents `needs_sign_in`; transient network/5xx failures preserve credentials and retry through the durability scheduler. Never serve an expired token as ready indefinitely. A 403 for API disablement, ACL, policy or quota does not prove missing OAuth scope and must not trigger scope widening.
- **Disconnect service:** disable/remove only its local binding, invalidate its generation and catalog proof, and stop exposing its tools. Say “Removes this service from mcpfs; Google permissions remain.” If the last binding is removed, remove local credentials according to the existing retention/deletion policy; that is still not Google revocation.
- **Disconnect group:** remove all local group bindings/credentials with a count and affected service names. Do not conflate this with deleting an OAuth app (client config), which is also not revocation.
- **Revoke Google access:** a separate explicit destructive action. Preview all known affected bindings and warn that Google may also invalidate grants for other clients in the same project, including ones mcpfs cannot enumerate [S1]. Freeze/invalidate the local group before remote revocation so in-flight refresh cannot resurrect it. Track `revoking`/retryable outcome durably; never report remote success on timeout. Unknown remote project membership means the warning cannot promise a complete affected-services list.
- Separate narrow tokens reduce local blast radius but do not guarantee Google project-level revocation isolation. Strong read/write or service isolation needs appropriately separate provider projects/registrations and operational ownership; do not create those projects, incur charges, or change live clients as part of implementation automation.

### State machine and failure properties

```text
planned → staged → opened → redeeming → committed_complete | committed_partial
                              └─────→ declined | invalid_evidence | conflict | failed
staged/opened → expired | cancelled
committed_* → sync_pending → projected
active grant → refreshing → active(new token revision) | needs_sign_in
active grant → disconnecting/revoking → locally_disabled | revoked | revoke_retryable
```

Only a committed candidate changes active grant bindings. Every terminal flow outcome is immutable/replayable; cancellation/expiry cannot publish later. As in the existing flow, a crash after claiming redemption but before recording a terminal outcome must not re-exchange the same code; record an interrupted outcome after the completion lease expires and offer a new flow while preserving prior grants. A failed callback cannot mutate prior grant readiness. A grant revision change invalidates the old proof marker in the same transaction, not eventually during projection. No automatic consent loop exists. Callback traffic does not subscribe the user to new services added to the registry after staging. Single browser cookie behavior may serialize overlapping login windows; a mismatched older window fails safely with a restart action rather than relaxing CSRF checks.

### Compatibility and security-contract changes

- Preserve existing per-server ciphertext in place; associated data currently includes the server name, so ciphertext cannot simply be moved into a group row. Support a tagged resolver: `legacy_server_grant` or `shared_grant_binding`, with shared binding taking precedence only after an atomic successful migration. No double credential lookup or fallback from failed shared evidence into arbitrary headers.
- Existing independently verified single-scope grants remain usable. Migrate lazily by decrypting/re-encrypting into an explicitly selected group after successful new consent, or leave them alone. Never infer another service's readiness because an older token looks broad, a client lists scopes, or an OAuth app exists.
- Legacy unproven grants keep `needs_sign_in` and no tools. The current single-scope omission rule can remain for that established flow; new bundles require explicit evidence. A failed upgrade never deletes/rewrites those historical grants. Existing broad tokens are not remotely narrowed by a registry update or by local deletion.
- **Preserved invariants:** canonical per-preset origins/hosts/scopes, named tools only, protected auth headers, no custom widening, account/device allowed-server isolation, encrypted credentials, fail-closed runtime and catalog readiness, callback binding, stale-refresh protection and prior-grant preservation.
- **Deliberate new contracts needing review:** one flow can target multiple immutable servers; one grant can serve multiple presets; consent request scope is a server-derived bundle union plus reviewed identity scopes; proof markers become grant-version-aware. These extend the current one-server/one-scope assumption rather than bypass it. The individual preset runtime still asks only for its own exact required scope.
- Broader tokens increase consequences of credential exposure and centralize refresh failure. A server-side named-tool boundary limits mcpfs execution, **not what a stolen bearer token could do**. Offer narrow individual connections, keep refresh credentials centralized, and document the trade-off before enabling bulk consent.

### Google launch gates remain separate

A bundle does not reduce verification obligations. Every requested scope needs a legitimate user-facing purpose, policy eligibility and correct consent declaration. Gmail read and Drive metadata read are restricted despite being read-only; consult their current scope classifications through the existing [Google scope references](google-first-party.md#verification-and-release-gates). Restricted server-side access/storage may require Google verification and an independent recurring security assessment unless a real documented exception applies [S3]. Including previous project grants can also cause warnings/errors for unapproved scopes [S1].

No public-rollout flag until owners decide audience, branding/privacy/retention, permitted agent/data uses, per-scope verification and assessment requirements. No live Cloud project changes, credential collection, tester enrollment, billing or user-data probes are authorized by this design. Offline implementation need not wait for those external decisions.

### Tests to add

Extend existing `test/oauth-app-connect.test.ts`, `test/oauth/connectors.test.ts`, `test/oauth/oauth-callback-idempotency.test.ts`, Google runtime/catalog tests and `specs/oauth_connector.spock`; use synthetic provider responses.

- Scope algebra: deduped registered read union; malicious scope/host/authorization-param override rejected; writes excluded including pending/retry/alias targets; literal exact subset; no scope-fragment union across tokens.
- Consent matrix: all, subset, identity-only, empty, malformed, omitted, denied; extra historic write scope recorded but never activates writes; successful partial result and no automatic re-prompt. Preserve different old working bindings when a candidate omits them.
- Identity/client: different `sub`, wrong issuer/audience/nonce, expired identity evidence, ambiguous app, deleted/rotated app, unknown legacy subject and multi-account groups. Use known library verification fixtures, not a new JWT verifier.
- Concurrency: duplicate/cookieless terminal replay; wrong nonempty cookie; competing bundle/single reconnect; target delete/recreate or changed preset; removed app; old refresh after new consent/disconnect; token rotation with two dependent servers and exactly one refresh request. Simulate eviction/restart so in-memory mutexes are not the sole correctness boundary.
- Failure preservation: arm/write-ahead/transaction/token/identity failures retain prior live grants and proof markers; post-commit sync failure recovers without another consent; expired flow cannot publish. Scope loss on refresh updates every dependent catalog/description/invoke gate atomically.
- Compatibility: old verified single-scope grant works, old unproven grant does not, old broad config cannot restore writes/custom tools/hosts; incremental option cannot attach a write binding. Offline acceptance includes these cases; controlled live verification is a separate owner-approved gate.

## B. OAuth + OpenAPI connectors

### What OpenAPI does and does not provide

OpenAPI describes servers, paths, operations, parameters, schemas and security requirements [S4]. It does **not** register an OAuth app, supply its secret, guarantee provider support for PKCE/DCR, prove that a GET is harmless/free, or ensure descriptions match real authorization. An API may have an official spec but use API keys, proprietary signing, machine credentials, restricted partner access, or no permitted third-party client flow.

Security schemes in one requirement object are **AND**; alternative objects in `security` are **OR**. Operation-level requirements override the document default; empty requirements can permit anonymous calls. Compile the selected requirement exactly; do not flatten all available scopes, treat every scheme as optional, or attach every stored credential. Available `flows.*.scopes` is not the required scope set for every operation [S4].

### Proposed ingestion and compilation boundary

```text
account-owned URL or uploaded JSON
  → bounded untrusted spec snapshot
  → parsed supported OAS + pinned origin/security policy
  → selected, reviewed operation contracts
  → immutable connector version
  → authenticated connection + grant/binding
  → catalog search/describe → typed named operation execution
```

An import creates a **draft**, not a connected service, token exchange, network probe, or immediately executable tool catalog. Show source URL, version/hash, API/auth destinations, operation count, permission requirements, writes/cost warnings and unsupported features before activation.

**Initial supported subset (an intentional limit, not all of OpenAPI):** JSON OpenAPI 3.0.x and 3.1.x; local `$ref`; JSON request/response media types; explicit, tested parameter serialization; authorization code + S256 PKCE or header API key/Bearer. Reject Swagger 2.0, YAML, external references, recursive/unsupported schema constructs and unsupported auth with precise diagnostics initially. A later curated conversion is preferable to silently losing constraints.

- Stream-cap spec download/upload at **2 MiB**, bound parse depth/reference traversal/schema complexity and selected operations (initial cap **100** per connector version). These are proposed initial guardrails to tune from fixtures, not measured platform limits. Bound account-wide draft storage, import attempts and CPU time too.
- Authenticate ownership before ingestion. URL fetch uses a dedicated no-credentials importer; reject URL userinfo and secret-bearing URLs. Never send existing OAuth/API credentials to a spec URL. Uploaded JSON supports private/unstable publication without needing a public fetch; reject embedded secrets and redact credentials/examples before durable storage.
- Store an immutable **exact accepted snapshot** privately with digest, source provenance, import time, declared OpenAPI/info version and compiler version. Store sanitized normalized contracts separately. Disable automatic URL polling initially. ETag is metadata, not integrity or authorization. Keep private specs out of public Artifacts/repos; provide owner deletion/retention semantics.
- Compile to a trusted `NamedOperationContract`: stable namespaced tool ID, version, method, normalized base/path template, exact API/auth origins, required security alternative/scopes, access/cost classification, request parser, response handling policy and limits. Reject duplicate/colliding operation IDs; if missing, use deterministic method+path identity. Review naming changes on drift, not silent rebinding of an existing name to a different operation.
- Parse supplied tool arguments into typed path/query/header/body values. Implement OAS style/explode/encoding only when tested; reject unsupported shapes rather than guessing. Account for 3.0 nullable versus 3.1 JSON Schema semantics, required fields, enums, composition, additional properties and formats. Avoid claiming an output schema is enforced when it is only documented. Do not silently drop provider fields: return bounded raw JSON when safe, with explicit schema-mismatch diagnostics, or fail when safe decoding is impossible.

### Selection, discovery and execution

Do not publish thousands of operations as top-level tools. A curated version selects a small useful set (target **5–20** named read operations for the first connector); self-serve requires explicit operation selection. Catalog search returns brief candidates, and `queryToolCatalog` describe returns the exact selected tool schema on demand. Existing generated modules contain only enabled selected operations. Limit search result sizes; no auth network call is necessary just to inspect an accepted draft's metadata.

Do **not** reuse `ConnectorTemplate.access` as a generic OpenAPI security switch: current code couples that flag to Google single-scope checks and fixed Google behavior. Add a parsed execution-policy variant such as `legacy_custom`, `fixed_google_preset`, or `versioned_named_operations`; `resolveConnectorTools` and invocation must dispatch deliberately. A named-operation connector **never** gets `request`, caller-supplied URL/method, custom declarative additions, arbitrary headers, or an executable expression from the spec.

Host allowlisting alone is insufficient: construct the exact accepted method/path from the immutable operation plus typed arguments. Keep base paths, prevent URL normalization from changing the operation, encode path segments, and reject credential/header overrides. Links, examples, callbacks, webhooks and externalDocs are inert metadata, not automatic fetches or workflows. Pagination cursors are data; do not follow arbitrary provider-returned URLs with credentials.

### OAuth adapter policy

| Variation | Proposed behavior |
| --- | --- |
| Authorization code + PKCE | Reuse account OAuth app encryption/callback/state/refresh primitives. Pin issuer, auth/token endpoints, resource/audience and callback to the accepted connector version; require S256. Declared OpenAPI flow alone does not prove interoperability. |
| Client registration | Client ID/secret come from an explicitly chosen account app or reviewed built-in app. A spec's URLs are not a license to auto-create registrations. Reuse existing MCP discovery/DCR only on the remote-MCP path; generic REST DCR requires separately trusted discovery/registration metadata, owner action and anti-abuse limits. |
| Client credentials | Separate future machine-identity flow, not user “Sign in.” Explicit tenant/application authority, required scopes, expiry and encrypted client secret. Do not accidentally reuse a human refresh grant or label this a user approval. |
| Header API key / HTTP Bearer | Separate encrypted credential reference; never in specs, default headers, generated code or logs. Initial version rejects cookie/query-key auth; later exceptions need a redaction/transport review. Bearer scheme does not mean OAuth discovery exists. |
| OAuth extras | Curated adapters may specify exact additional parameters such as Google `access_type` or provider audience, response normalization and Basic/body client auth. Server-controlled protected fields (state/client/callback/scope/PKCE) cannot be overridden by user extension fields. Do not run executable `x-*` extensions. |
| Unsupported flow | Reject implicit/password, unreviewed proprietary signing, mTLS/private-key auth and unsupported multi-scheme combinations initially. Name the unsupported requirement; do not downgrade to weaker auth or send a token to a different server. |

Generic scope omission follows a provider-specific verified-evidence policy. Do not extend Google's bulk scope inference to arbitrary services. A provider reporting no scopes may need an approved adapter before precise multi-operation readiness can be asserted. Scope text alone also does not classify an operation's side effects.

### Read-first and write approval

GET/HEAD are **read candidates**, not proof of safety, privacy or zero cost. Some APIs charge credits or expose sensitive data; a misleading GET can have side effects. Curators classify each selected operation; imported operations default to **unreviewed/disabled** until the owner reviews them. POST/PUT/PATCH/DELETE are mutations by default; reviewed search POSTs may be classified as read only with a documented provider contract. Unknown verbs/extensions remain disabled.

Enabling a mutation has two independent gates: explicit selection of the write operation/needed OAuth permissions, then a trusted invocation confirmation policy appropriate to its effect. Preview the exact target and bounded arguments; bind approval to account, connector/operation version and argument identity, with expiry/single-use semantics. A model-supplied `confirmed: true` is not user approval. Initially prohibit unattended writes. Credentials supporting a read/write superset do not auto-enable writes. Provider descriptions or MCP annotations are hints, not the enforcement point.

Set imported writes non-idempotent unless a reviewed adapter provides an actual idempotency contract. No automatic retry after timeout/ambiguous response or OAuth-refresh retry that resubmits a possibly completed mutation. A 401 may refresh credentials, but do not redispatch an unconfirmed/ambiguous write. Report “outcome unknown” and provide a read-based reconciliation action where the API supports one.

### Security, resource use and isolation

- **SSRF/credential destinations:** pin exact API and auth origins/paths at activation, including path/operation-level `servers` overrides and fixed server-variable values; no wildcard tenant hosts or caller-controlled base URL. Reject non-public HTTPS destinations, userinfo, nonstandard ports and local/metadata targets. Revalidate every outbound destination; named operation requests and token/spec fetches default to **no redirects**. Any later redirect exception must preserve the exact accepted operation and credential destination.
- Existing host-string guards are reusable but **not a complete egress design** for arbitrary self-serve hosts. Require an egress mechanism that enforces public resolved addresses and prevents DNS resolution/rebinding from reaching private infrastructure. Verify Cloudflare runtime behavior or route through a controlled enforcing fetcher; public URL syntax checks alone do not close this requirement. Until that boundary is demonstrated, import remains admin-gated to exact reviewed official hosts. This is a self-serve launch blocker, not a reason to weaken fixed curated policies.
- **Limits:** initially cap accepted JSON upstream bodies at **1 MiB decoded**, request bodies at **256 KiB**, and whole-operation deadline at **30 seconds**, with smaller configurable per-operation caps. Enforce during streaming and before parsing, including errors and compressed-body expansion, not after `response.text()`/`arrayBuffer()`. Limit pages, batch counts, nesting, generated schema size and account concurrency. Cancel overflow; return an explicit bounded error, never silently valid-looking truncated JSON. File/download support needs a separately authorized artifact path, not base64 of arbitrary bodies.
- **Credentials and redaction:** retain encrypted account-DO storage and existing redaction collection; separate spec provenance from secret references. Redact authorization codes, verifiers, client secrets, tokens, secret parameters, error bodies and sensitive URL queries from logs, traces, redirect summaries and tool errors. Spec descriptions and provider response text are untrusted content; never treat them as instructions to tools or humans. Sanitize rendered markup and tool names.
- **Tenant boundary:** every draft/version/connection/grant/catalog query is scoped to the authenticated account. No shared token cache, import credential reuse, cross-account spec access or “same email” joining. Device `allowedServers` continues to filter search/describe/invoke. Public spec contracts may be shared only without account secrets or private overlays. Include quotas and per-account queue fairness so one imported giant spec cannot starve other tenants.
- **Observability:** emit existing structured event/span conventions with flow/group/connector version and operation IDs, outcome category, scope counts and duration; not token values, provider-subject/email, raw spec/response bodies or end-user queries. Differentiate consent failure, scope mismatch, schema mismatch, rate limit, disabled API and sync backlog. No new telemetry system is needed.

### Version drift and lifecycle

Accepted specs are immutable. Reimport produces a draft version and a readable diff of operations, schemas, methods, hosts/auth endpoints, scopes, write classifications and costs. Any execution/security-affecting change requires explicit review and activation; additions are **off by default**. Do not let a minor `info.version` edit silently widen behavior. On activation re-evaluate scope proofs, bind tools to the new version and invalidate obsolete catalog entries atomically. Outstanding confirmations/flows for the old changed contract cannot authorize the new one.

Keep the previous accepted snapshot for rollback/audit according to retention policy; never erase validated historical artifacts to make the new import pass. A provider removing an endpoint results in a bounded upstream failure, not fallback to raw requests, a guessed path or broader permissions. Rollback to a prior accepted spec is explicit and does not resurrect revoked credentials.

**Curated** means maintainers own source provenance, fixed host/auth policy, selected operations, accurate schemas, access/cost classification, offline fixtures and provider adapters; the user still owns consent and credentials. **Self-serve** means an account owner imports and selects a bounded draft within platform-enforced policy; it does not make an arbitrary spec trustworthy or entitle an agent to activate writes. Admin gate initially limits who can review/import arbitrary hosts and advanced adapters.

### Offline fixtures and acceptance

Add importer/compiler and runtime tests beside existing connector suites; do not call customer APIs or incur credits to test import.

- Golden specs: one official header-key API and two authorization-code providers with distinct auth conventions; tiny hand-authored fixtures for every supported schema/serialization feature. Confirm exact method, URL, query, headers, body and output schema, not only tool names/counts.
- Unsupported OAS dialect/features, duplicate IDs/JSON keys, invalid references, cycles, excessive depth/size and unsupported media/auth are rejected without partial activation. Include 3.0/3.1 nullable and composition cases; deterministic compile/version round-trips.
- Security inheritance/AND/OR, empty security, operation servers/base paths, host policy, credential destination, encoded path values, body limits/deadlines and no raw-request escape. Use controlled fixtures only; no scanning external services.
- Mutation gates: opt-in cannot be forged through args, schema/argument change invalidates confirmation, read classification cannot be changed by the caller, no ambiguous mutation retry, paid GET is not treated as free.
- Tenant and device isolation across import/version/grant/catalog/execution; scope loss after refresh removes discoverability and runtime access; imported descriptions do not become trusted instructions.
- Spec drift: method/host/scope additions need review, disabled operations stay disabled, failed activation retains old version and grants, rollback preserves history and never restores revoked authority.
- One offline acceptance command should exercise both bundle consent and imported operation contracts, plus the existing server invariants. The existing `pnpm acceptance:offline` can include the new suites; it is not a replacement for formal checks or owner-approved provider interoperability tests. This docs-only spike ran no application tests and makes no acceptance-pass claim.

## Phased delivery and blockers

Effort below is rough engineering effort for an experienced maintainer including focused offline tests and review; it is not a calendar commitment or a claim that implementation has begun. Independent integration follows the project's no-PR workflow: validated isolated branches, peer review, fast-forward main and push by the integration owner. **This spike does not integrate or push main.**

| Slice | Deliverable / acceptance | Rough effort | Dependencies / gates |
| --- | --- | --- | --- |
| 0. Hosted provider first | Add or verify the official PropertyData remote MCP path with offline discovery/auth/catalog fixtures and truthful credit copy. No REST importer required. | 1–2 days if current MCP interoperability suffices | Official endpoint is documented [S6]; verify runtime compatibility separately. Real account sign-in/credit calls require owner permission; no billing setup. |
| A1. Shared-grant foundation | Add grant/binding/flow types and additive storage, versioned proof resolver and centralized refresh; preserve old single-server behavior. Model stale refresh, partial coverage and disconnect properties. | 3–5 days | Review encryption associated-data migration and exact proof invariants; no user consent changes yet. |
| A2. Google read bundle | One selected-read union approval, OIDC identity verification, explicit scope evidence, partial commit summary, no automatic retries, generation binding and offline callback/refresh/replay fixtures. | 3–5 days | Depends on A1. Identity scopes/copy need review. Existing external Google launch gates remain; no deployment approval inferred. |
| A3. Consolidation / remote revoke | Optional incremental reuse and explicit migration; honest project-wide revoke impact, durable revoke state. | 2–4 days | Same-subject evidence and owner policy for broader historic grants. Can defer: not required for initial one-round-trip support. |
| B1. Curated OpenAPI vertical slice | Immutable JSON spec compiler, supported subset, one header-key official spec then one PKCE official spec, 5–20 named read operations, hard streaming caps, catalog integration and golden offline fixtures. | 5–8 days | Establish `versioned_named_operations` policy rather than piggybacking Google-only `access`; choose actual official specs and permitted usage before committing connectors. |
| B2. Additional curated providers | A second OAuth convention and accurate drift/auth fixtures; extend only necessary serialization/auth capabilities. | 2–4 days/provider | Provider app availability, authorization terms, schema quality and costs. Do not claim universal OAuth/OpenAPI support. |
| B3. Admin-gated BYO | Account-owned import URL/JSON drafts, version diff/review, quotas/isolation and exact-host activation. | 5–8 days | Proven safe outbound resolution/egress boundary; parser and private-spec retention review. No public self-serve while those are unresolved. |
| B4. Writes and broader self-serve | Trusted per-invocation confirmations, carefully reviewed machine auth/DCR/etc.; broaden only from measured demand. | Separate scoped design | Not a prerequisite for read-first. Human approval infrastructure and provider-specific authority/cost decisions are genuine blockers, not permission queues for routine coding. |

**Build first:** hosted MCP for the immediate property-data use case where compatible; independently, A1→A2 for the user's consent problem and B1 for a reusable read-first OpenAPI path. Do not block these on a universal importer, write automation or a public Google launch. Do not begin implementation from this docs-only assignment.

### Alternatives and decisions still needing agreement

- **Keep sequential Connect All:** smallest/no schema migration and narrow local tokens, but repeated sign-ins remain. Keep as compatibility path and individual least-privilege choice; it does not satisfy the requested bulk UX by itself.
- **One token copied per preset:** avoids some resolver work but duplicates refresh ownership, rotates inconsistently and misrepresents revocation. Rejected.
- **Global provider grant per OAuth app:** confuses app credentials with a user's identity and breaks isolation. Rejected.
- **Always incremental:** convenient consolidation, but silently expands read tokens using historic project approvals. Rejected as the default. Optional explicit consolidation can be added after identity and disclosure policy exists.
- **Generate every OpenAPI path with generic `request`:** fewer compiler restrictions but loses named-operation policy, least privilege and usable tool budgets. Rejected; keep generic custom connectors a separately explicit product, not fallback from failed imports.
- **Universal self-serve now:** attractive breadth but unbounded schema/auth/egress compatibility and support burden. Curated slices provide reusable mechanisms without advertising guarantees we cannot enforce.

Before A2 acceptance, agree whether bulk read selection is primary or secondary and approve `openid email` identity scope disclosure. Before public self-serve, establish the enforcing egress boundary and spec retention policy. Scope verification, real provider accounts, registration rights and possible costs remain external decisions; none prevents offline design/implementation of the narrow foundations.

## Sources and scope of verification

Primary sources inspected on 2026-12-30; relevant sections rather than an assertion that every linked specification was read in full. Repository source is pinned above. No live OAuth, provider user data or API tool calls were used.

- **[S1] Google, [Using OAuth 2.0 for Web Server Applications](https://developers.google.com/identity/protocols/oauth2/web-server):** authorization scope parameter, Step 6 scope checks, incremental authorization and project-wide revocation. Multiple scopes ≠ all scopes approved; `include_granted_scopes` can aggregate previous clients' approvals.
- **[S2] Google, [How to handle granular permissions](https://developers.google.com/identity/protocols/oauth2/resources/granular-permissions):** partial checkbox approval and re-prompt only after clear intent to use the missing feature; identity versus service consent screens.
- **[S3] Google, [Restricted scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification):** least privilege, permitted application types, exceptions and server-side restricted-data security-assessment obligations. No conclusion here that mcpfs qualifies for any exception.
- **[S4] OpenAPI Initiative, [OpenAPI 3.1.2](https://spec.openapis.org/oas/v3.1.2.html):** Operation, Server, Schema, Security Scheme, OAuth Flows and Security Requirement objects; operation-level overrides, security AND/OR and available versus required scopes. Implementation must separately test the promised 3.0 dialect support.
- **[S5] Google, [OpenID Connect API Reference](https://developers.google.com/identity/openid-connect/reference):** verified ID-token claims, stable `sub`, audience, nonce, identity scope requirements and discovery/JWKS. Use maintained library verification, not newly invented token-validation logic.
- **[S6] PropertyData, [AI connection guide and MCP reference](https://propertydata.co.uk/ai):** official remote MCP URL `https://api.propertydata.co.uk/mcp`, OAuth/PKCE and registration options, credit-bearing tools. Documentation establishes an integration candidate, not successful mcpfs interoperability or any relationship with OpenRent.
- **[S7] IETF, [RFC 6749 §5.1](https://www.rfc-editor.org/rfc/rfc6749#section-5.1):** omitted token scope can mean unchanged requested scope. Current connector implementation uses this for recorded single-scope/previously verified refresh evidence; the new granular bundle intentionally adopts a stricter explicit-evidence policy.
