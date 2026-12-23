# Google Maps: setup readiness only

**Blocked: retention and attribution review required. Not connected, not live-tested.**

This is an offline setup reference for Google's hosted **Maps Experience agent
tools** (formerly Maps Grounding Lite). It adds no adapter, production catalog
entry, credential registration, connection, or paid probe. No core behavior changes.

[`setup.example.json`](./setup.example.json) is inert documentation, **not an
importable mcpfs configuration**. Its disabled/policy fields are intentions, not
runtime switches or enforcement. The baseline already has a `google-maps`
catalog entry in `packages/mcpfs-server/src/account/catalog/apps-catalog.ts`,
labelled `oauth`. **That existing listing remains discoverable, unvalidated and
not launch-approved.** These documentation/config/test files neither change nor
disable it. A separately integrated description-only preview warning would not
hide the listing or validate its OAuth flow. Its advertised auth mode is not proof
of verified automatic OAuth. The catalog's `CuratedAppEntry`
schema has no readiness, visibility or disabled flag; the example's
`catalogCandidate.published: false` describes only this proposed example.
Do not feed it to `mcpfs migrate`: migration is
secret-blind and does not import headers. There is no new `mcpfs maps` command.

## Official connection contract

Google documents a hosted MCP server at **https://mapstools.googleapis.com/mcp**,
using **Streamable HTTP**. Use the native external-MCP path, not a custom REST
connector or an API-key query parameter.

- API key: `X-Goog-Api-Key` custom header.
- OAuth: Google's scope is
  `https://www.googleapis.com/auth/maps-platform.mapstools`; Google documents an
  OAuth client ID/secret and consent configuration. mcpfs automatic Google OAuth
  discovery, client registration, refresh, and end-to-end sign-in are **unverified**.
  A supplied access-token header alone does not establish refresh support.
- Production prerequisites: a Google Cloud project, billing, enabled
  `mapstools.googleapis.com`, and appropriately restricted credentials. These are
  owner actions requiring separate approval, **not actions performed here**.
- Do not register a demo key, enable billing/APIs, inspect existing credentials,
  or call any Google MCP method to validate this document.

### Header entry and environment placeholders

The CLI `collect_server_headers` reads `--header-stdin`, hidden `--header NAME`
values, or `NAME=value`; it resolves **`op://` references only**. It does **not**
interpolate `${GOOGLE_MAPS_API_KEY}` in JSON or a single-quoted CLI argument.
The placeholders in the example are never actual secrets.

The following is a **future, manual connection example only**, after all blockers
below are resolved and the owner separately authorizes a connection. **Do not run
it for readiness testing**: `mcpfs add` registers/discovers an upstream server.
Shell expansion occurs before stdin reaches mcpfs; the key is not an argv value.
Disable shell tracing and terminal/session recording first. Provision the environment
out of band; do not print or inspect it. Do not save headers to a file.

```sh
# DO NOT RUN during setup-readiness work.
: "${GOOGLE_MAPS_API_KEY:?Set privately outside this example}"
printf 'X-Goog-Api-Key=%s\n' "$GOOGLE_MAPS_API_KEY" |
  mcpfs add google-maps https://mapstools.googleapis.com/mcp --header-stdin
```

An alternative future API-key entry is the CLI's hidden `--header X-Goog-Api-Key`
prompt, avoiding shell expansion entirely. Existing encrypted-header storage and
redaction are not proof that Google content retention is safe.

## What the native implementation establishes offline

Paths below are relative to the repository root (baseline `7db579a`):

| Area | Evidence and limitation |
| --- | --- |
| Header forwarding | `packages/mcpfs-server/src/mcp-client.ts`: `buildHeaders` forwards custom headers on initialize, notification and tool requests; JSON/SSE accepted. Same-origin redirects only; cross-origin redirect rejected before credentials can be forwarded. |
| Native dispatch | `packages/mcpfs-server/src/account-do.ts`: `runUpstreamToolCall` creates the upstream client with configured headers and applies secret redaction to results. |
| Raw result | `McpHttpClient.callTool` retains `content`, `structuredContent`, `isError`. This is a normalized result, **not** byte-for-byte upstream data or a guarantee of arbitrary top-level `_meta` preservation. |
| Generated client | `packages/mcpfs-server/src/projection/projector.ts`: `callMCPToolRaw` retains both content channels. Ordinary generated tool wrappers call `callMCPTool`, preferring `structuredContent`; this can discard attribution/source blocks present only in companion `content`. |
| Codemode | `packages/mcpfs-server/src/codemode-runner.ts`: `unwrapMcpToolCallResult` also prefers `structuredContent`; output-budget truncation can remove supporting sources. Not an attribution-safe rendering guarantee. |
| Local forwarding | `crates/mcpfs/src/api/client/http.rs`: `call_rpc` forwards the response body; no automatic result-file write in this function. |
| CLI interpolation | `crates/mcpfs/src/foundation/secrets_input.rs`: values are passed through except `op://` resolution. `crates/mcpfs/src/ops/migrate.rs` deliberately ignores headers/env. |

**Historical unsafe persistence on baseline `7db579a`:** `mcp-client.ts` includes upstream
HTTP body excerpts and JSON-RPC provider messages in thrown errors.
`packages/mcpfs-server/src/account/repos.ts` writes the error message into
`error_summary` in the call log (30-day retention). Successful invocation audit
records are metadata-only, but failed responses can therefore persist provider
content. Launch requires the independently tested remediation below to be
included in the running code; its local integration alone does not establish
installation/deployment or approve downstream host retention.

A separate sink-only remediation, `dee74efaa2534d0cbb4c78b82624d43dccfd0e54`,
makes future audit error writes use finite metadata summaries instead of provider
or caller exception details. Independent QA verified HTTP-body/RPC-message errors,
unknown `Error`, local `HttpError` message/errorCode, and thrown strings: the
unchanged regression improved from 5 failures/8 passes on baseline `7db579a` to
13 passes on the candidate. Code including this reviewed fix closes that audit
sink for future writes; the baseline finding above does not describe the fixed
sink. This is not a claim of installation/deployment, historical-log cleanup, or
Maps launch approval. It does not solve other logs, downstream host/provider
retention or attribution rendering.

No automatic raw-result-file cache was found in the inspected forwarding paths,
but this **does not mean no provider content is persisted**, as errors demonstrate.
The inspection is not an end-to-end retention audit: caller scripts,
agent tool-result files, transcripts, logs, backups, model-provider retention,
and evaluation systems can persist content outside them. A raw-return helper is
not permission to write raw results to disk.

## Retention and attribution: release blockers

1. **Review the chosen model/provider and every consuming harness.** Google says
   content must not be cached/stored by or used to improve the chosen LLM outside
   applicable terms. No training, model improvement, general-purpose result
   archive, or automatic raw result-file caching. Any unsafe/unbounded retention
   keeps Maps **blocked**. Do not silently rewrite core retention for this setup.
2. **Classify stored data and purpose.** Current service-specific terms allow
   limited caching of *Grounded Output*: up to 30 consecutive days for evaluating
   or optimizing performance/display, or up to two years in an end user's chat
   history for that user's history/context. These exceptions are **not blanket
   permission to persist raw tool/API responses**, extracted Maps datasets,
   debugging files, or training corpora. Require owner/legal review, explicit
   purpose, deletion/backup policy, and verified expiry before any storage.
3. **Verify end-to-end source preservation and rendering.** Keep response content
   and structured content together in memory. Do not just return a route duration,
   strip source metadata, or truncate away attribution. A future consumer may use
   `callMCPToolRaw` from the generated `client.ts`, but must still review normalized
   fields/redaction and preserve all required sources. No Maps helper here fixes
   the ordinary generated-wrapper/codemode loss described above.
4. **Show attribution with supported output.** Google Maps sources must immediately
   follow the content they support and be reachable within one user interaction.
   Preserve `routes[].attribution` (including returned title and URL), place
   `googleMapsLinks`/attribution, and other source fields. Place previews link to
   `googleMapsLinks.placeUrl`; use returned source titles/URLs and Google's text
   attribution guidelines, not an invented link. Voice interfaces also require a
   compliant companion UI and active/persistent disclosures.
5. **Obtain explicit paid Pro consent before live routing.** The native connection
   itself does not restrict tools/arguments or enforce this example's policy.
   A reviewed enforcement boundary is required before enabling autonomous use.

## Traffic and cost defaults

The inert route example uses `ROUTING_PREFERENCE_TRAFFIC_UNAWARE`. It is a planning
estimate, **not a live ETA**. Even Essentials requests can be billable: no test
here sends one. No automatic retries or smoke probes against Google.

Live traffic requires an explicit owner opt-in to the paid **Pro** option
`routing_preference: "ROUTING_PREFERENCE_TRAFFIC_AWARE_OPTIMAL"`; default is disabled.
A generic request for directions is not paid consent. Do not execute that option
for `WALK` or `BICYCLE`; Google documents it as unsupported. For transit it uses
real-time data when available. Live results are not guaranteed real-time everywhere.

More than 10 intermediate stops also selects Pro. Other tools have Pro options
(e.g. `search_along_route`, extended place details, larger searches, pollen and
historical air quality); a traffic-only toggle cannot enforce an Essentials-only
budget. This documentation supplies no runtime spending guard. Google does not
provide turn-by-turn navigation through this tool; walking routes require the
provider's beta/path-availability warning.

## UK versus EEA billing terms

Choose terms by **billing account address**, not route destination, current user
location, or a UK-themed example. The UK is not in the EEA: a UK billing account
uses the non-EEA Maps Platform/service-specific terms, subject to its agreement.
An EEA billing account uses the separate EEA agreement/service-specific terms;
review Google's EEA transition rules and any existing-contract exceptions. Do not
infer service availability or agreement eligibility from this example.

Both currently published sets have Maps Experience Agent Tools provisions
(non-EEA section 10; EEA section 11), including purpose-limited Grounded Output
retention exceptions and restrictions on extraction, modification and training.
Attribution and source links remain required. Confirm the applicable version
before enabling; this is an engineering checklist, not legal approval.

## Offline checks

With repository dependencies installed and Bun available, from the repository root:

```sh
bun test docs/google-maps/readiness.test.ts
```

Tests inject an in-memory fetch implementation: no network listener, credentials,
Google calls, or production state. They verify headers, JSON/SSE responses,
same-origin redirect boundaries, both content channels and normalized-result
limitations; they also pin the inert disabled/non-live configuration. They do not
prove live authentication, billing eligibility, host retention or UI compliance.
The existing Rust CLI header-collection test can also be run without API calls:

```sh
cargo test --offline -p mcpfs --test unit_and_vfs \
  secrets_input_supports_stdin_hidden_prompt_and_op_refs -- --exact
```

`${ENV}` non-interpolation was confirmed by inspection of `collect_server_headers`
and `resolve_op_references`; the shell fixture tests only shell-to-stdin expansion,
not an authenticated CLI invocation.

## Official references

Reviewed 2026-12-23; documentation and terms can change.

- [Maps Experience agent tools: setup, OAuth scope, SKUs and policies](https://developers.google.com/maps/ai/maps-experience-agent-tools)
- [Compute routes: traffic options and billing](https://developers.google.com/maps/ai/maps-experience-agent-tools/compute-routes)
- [Attribution requirements](https://developers.google.com/maps/ai/maps-experience-agent-tools/attribution)
- [Non-EEA Maps Platform terms](https://cloud.google.com/maps-platform/terms) and [service-specific terms](https://cloud.google.com/maps-platform/terms/maps-service-terms)
- [EEA Maps Platform terms](https://cloud.google.com/terms/maps-platform/eea) and [EEA service-specific terms](https://cloud.google.com/terms/maps-platform/eea/maps-service-terms)
