# Read-only UK/EU groceries MCP adapter

A standalone, local-only Hono application using the maintained MCP SDK's **stateless Streamable HTTP** transport. It bridges the official anonymous **Open Food Facts** and **Open Prices** REST APIs. It is not an official provider MCP server, a retailer connector, a stock service or a checkout service.

No changes to mcpfs authentication, global connector kinds, UI, Rust or production configuration. No generic `request` escape hatch. Nothing is connected or deployed by installing or running this package.

## Run locally

Requires Node.js 22.18+ (native TypeScript) and npm. From this directory:

```sh
npm ci --ignore-scripts
npm run selftest # offline SDK + fixtures; no identity or listener needed
npm run typecheck
npm test

# Supply your real public app identity and contact. Neither value is a secret.
export GROCERY_APP_NAME=my-grocery-assistant
export GROCERY_CONTACT=https://your-project.example/support
npm run doctor  # checks identity format offline; never prints supplied values
npm start
```

Both configuration values are mandatory for `start` and `doctor`: a missing/invalid identity fails before any network request or listener, naming each field to fix without echoing supplied values. App name is 1–64 characters, starts with a letter, and uses letters/digits/dots/underscores/hyphens. Contact may be an email or a credential-free HTTPS support URL (no query or fragment), at most 200 characters. Do not put secrets in the identity/contact.

### Diagnose locally, without provider traffic

| Command | What it checks | What it does not check |
|---|---|---|
| `npm run doctor` | Your environment's identity/contact format; prints the fixed endpoint and next steps. | No socket, port availability, identity ownership or upstream access. |
| `npm run selftest` | Actual SDK initialize/list/call through Hono, all four tools, fixture attribution/privacy/unknowns, shared spacing and Retry-After cooldown. | No environment identity, socket, public requests, live data or upstream health. |
| `npm start -- --help` | Shows local command usage without requiring identity. | Does not start anything. |

A successful self-test ends with `PASS offline self-test`; a failure identifies the last `CHECK` and exits nonzero. Run `npm test` for detailed assertions. Synthetic fixtures never fall back to the network. The self-test uses injected time rather than sleeping or changing real rate limits.

If startup reports **8796 already in use**, inspect the existing listener (for example `lsof -nP -iTCP:8796 -sTCP:LISTEN`) rather than starting another adapter. Nothing is stopped automatically, and no alternate host/port is opened. `doctor` and `selftest` still work with the port occupied. `/health` only confirms local HTTP readiness, not provider access.

The server binds **127.0.0.1:8796** only; MCP endpoint: `http://127.0.0.1:8796/mcp`. It rejects other Host values and cross-origin requests; no permissive CORS. `/health` is local readiness only. There is no remote access, client connection, account signup or deployment step. Future production exposure needs a separately reviewed authentication/perimeter and shared rate-limiting design; do not expose this unauthenticated example publicly.

`createGroceryApp(config, options?)` in `src/app.ts` also exports a Web-standards `fetch` app suitable for an eventual Worker host. Instantiate **once** per process/isolate, not per HTTP request. `options.fetchImpl` and `options.now` are dependency-injection seams for offline tests; `allowedHosts` is trusted host configuration, never tool input.

## Tools

All four tools have `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: true`. Unknown input fields are rejected, not forwarded.

| Tool | Arguments | Meaning |
|---|---|---|
| `get_product` | `{ barcode }` | Barcode/name, ingredients, allergen and trace tags, nutrient values **with their upstream units/basis**, quantity, country tags and product modification time. |
| `search_observed_prices` | `{ country, barcode?, observedAfter?, observedBefore?, page?, limit? }` | One page of community-observed prices; ISO observation dates, page 1–100, limit 1–20 (default 10). |
| `get_observed_price` | `{ country, id }` | One observation, only when its returned country matches. |
| `get_price_proof` | `{ country, id }` | Minimal public proof ID/type/date/source and metadata URL, only when its returned country matches. |

`country` is a strict uppercase enum: **GB plus the 27 EU countries**, not `UK`, `EU`, Norway, Switzerland or Iceland. This restriction applies to **prices/proofs**; product facts are global and product country tags are not availability claims. Barcode is an 8-, 12-, 13- or 14-digit string; keep leading zeros. IDs must be positive safe integers. Dates must be real ISO calendar dates, with lower bound not after upper bound.

### Output semantics

- Prices preserve observed date, source URL, public proof metadata, location name/city/country, currency, upstream `price_per`, package quantity and discount context (including loyalty conditions).
- **Missing country/date/currency/unit/discount information stays unknown (`null`).** No currency inference from country, no creation/update timestamp substituted for observation date. Zero remains zero.
- Detail/proof results can be `found`, `not_found`, `unknown_country` or `outside_requested_country`. The latter two suppress the record rather than claiming it belongs to the chosen region. Searches independently exclude unknown/wrong-country rows and report their count.
- `upstreamTotal` and pagination are upstream-reported, not a census verified by this adapter. The adapter verifies page/size/limit and returned barcode/date constraints rather than blindly trusting upstream filters. Undated entries may sort first upstream; supply date bounds to request dated results. Empty results are not proof of product/store unavailability.
- Missing facts are not synthesized; malformed provider responses fail honestly. Product HTTP 404/not-found is distinguished from upstream failure. Other HTTP errors, malformed JSON and schema mismatches are errors, not empty successful searches.
- Proof images, image URLs, OCR/predictions, owner identities/comments and receipt totals are **never returned or fetched separately**. Only minimal public metadata and the documented metadata endpoint link are returned. That public link can contain additional personal data upstream: do not automatically follow or republish it. No raw provider payloads are logged.

## Network and rate boundaries

One tool call makes **at most one** upstream GET. No joins, retries, following provider pagination links, image requests, writes, carts, user accounts or credentials.

| Provider | Fixed routes | Shared local budget |
|---|---|---|
| `https://world.openfoodfacts.org` | `/api/v3/product/{barcode}` with fixed field selection | 15 calls/rolling minute, at least 4.1 seconds apart |
| `https://prices.openfoodfacts.org` | `/api/v1/prices`, `/api/v1/prices/{id}`, `/api/v1/proofs/{id}` | 60 calls/rolling minute, at least 1 second apart, shared across all three tools |

The Open Prices local budget is deliberately below the documented average 120/minute. No free-text OFF search is exposed. There is at most one in-flight call per provider. Budget exhaustion returns `rate_limited` and `retryAfterSeconds`; callers must wait rather than hammer it.

Fixed HTTPS origins and paths, no caller URLs/headers, **redirects refused**, 8-second overall deadline including body, 256 KiB upstream body cap, 16 KiB inbound MCP body cap. Only JSON is accepted upstream. Error bodies are not echoed. HTTP 429 (and 503 with Retry-After) defers the whole provider budget using delta-seconds or HTTP-date Retry-After, with a conservative 60-second fallback when malformed/missing. No automatic retry is made.

**These budgets are in-memory per app/process/isolate, not global per-IP enforcement.** Restarting, creating another app, multiple Workers or other users on the same egress IP share the provider's external quota but not this gate. Before scale/production, add a shared upstream-budget gate and preserve Retry-After across instances. Provider IP limits and availability still apply.

The SDK handles initialize, negotiated protocol versions, notifications, tools/list, tools/call, argument validation and protocol errors. POST returns JSON; the optional GET SSE stream and session DELETE are not offered (405). Offline tests exercise a real SDK Streamable HTTP client against Hono, not a fake protocol implementation.

## Licensing, attribution and quality

Every successful domain response and provider tool error includes attribution and applicable caveats:

- **Open Food Facts:** [database ODbL](https://opendatacommons.org/licenses/odbl/1-0/), individual contents DbCL. Product images are CC-BY-SA but this adapter does not return them. [Official documentation and licenses](https://openfoodfacts.github.io/documentation/docs/Product-Opener/api/).
- **Open Prices:** ODbL; attribution/share-alike/database-combination obligations apply. [API and licensing guide](https://openfoodfacts.github.io/open-prices/guides/API/). The API software's AGPL license is not the database license. [Bulk/daily data exports](https://openfoodfacts.github.io/open-prices/guides/data/) are the documented route for bulk access.
- Volunteer nutrition/ingredients/allergens can be incomplete, inaccurate or outdated. Verify packaging. Missing allergen data **does not mean absent**. Not medical advice or a safe basis for allergy decisions.
- Crowd-observed prices are **not live stock, a current retailer quote or a checkout total**. Country/chain coverage and freshness vary. No comprehensive UK/EU coverage is promised.

Review the providers' terms and API usage/contact requirements before wider reuse; this example does not register the app or accept terms on your behalf. Official schemas used: [OFF product GET](https://openfoodfacts.github.io/documentation/docs/Product-Opener/v3/products/get-api-v3-product-code/), [Open Prices OpenAPI](https://prices.openfoodfacts.org/api/schema), [Open Prices interactive docs](https://prices.openfoodfacts.org/api/docs). Open Prices pagination is **`items`, `page`, `pages`, `size`, `total`**, not `results`/`count`.

## Validation

`npm test` is mocked/offline by default; local command tests use loopback only. `npm run selftest` is a fast standalone offline check requiring no real app identity. `npm run typecheck` covers source, tests and scripts. Dependencies and npm lockfile are contained in this subtree; no root lock/runtime wiring or global installs.

Optional, explicit real smoke (three anonymous GETs via the adapter, no writes):

```sh
GROCERY_APP_NAME=my-grocery-smoke \
GROCERY_CONTACT=https://your-project.example/support \
npm run smoke
```

The smoke uses one known barcode and one GB and FR page, limit 1, observation window **2026-11-01 through 2026-12-23**; it is a reproducible dated check, not a rolling coverage monitor. Run only when live traffic is intended. On 2026-12-23 it returned product `found`, GB upstream total 33 with one 2026-12-19 GBP observation, FR total 10,618 with one 2026-12-23 EUR observation. These are narrow dated-query results, **not** country/chain coverage guarantees. Separate two-GET validation also returned GB observation `381712` and minimal metadata for its public receipt proof `153632` (observed 2026-12-19); no images were fetched. Undated entries were also observed when no date bounds were supplied.
