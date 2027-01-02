# Signed incoming webhooks → MCP events

Turn a generic signed JSON delivery into the existing `upstream.event` stream. No provider registration, polling connector, UI, or new MCP tool is required.

## Run the disposable local example

With the repository's existing Worker dependencies and Node.js 22.18+/24+ available:

```sh
node scripts/smoke-inbound-webhooks.mjs
```

The example starts a local Worker on **127.0.0.1:8791** (must be unused), creates disposable accounts and an incoming source, signs an HTTP delivery, and subscribes through the real `/mcp` `events/subscribe` method to an ephemeral loopback receiver. It checks concurrent delivery retries, rejection, safe metadata, filters, cursor replay through `events/poll`, account/session isolation, revocation, and existing MCP discovery. The receiver deliberately returns one 503 to exercise the existing durable outbound retry.

No real keys, provider requests, installs, mount changes, or deployments. Generated secrets stay in memory; the printed temporary directory retains isolated local state for inspection. Processes started by the example stop when it finishes. Full offline regression checks remain:

```sh
node scripts/offline-acceptance.mjs
```

## API flow

Use an **unscoped authenticated account session** for management:

- `POST /api/events/sources` with `{"name":"orders"}` creates a source and returns its ID, `webhookUrl`, and a **one-time `webhookSecret`**. Keep that secret in your sender's secret store.
- `GET /api/events/sources` lists safe source metadata, never secrets.
- `POST /api/events/sources/:id/test` emits a synthetic `incoming.test` event through the live MCP event pipeline for an active source.
- `DELETE /api/events/sources/:id` revokes the source; future deliveries fail. Existing replay history is not deleted.

## One-step setup for connected apps & servers

For already-connected MCP servers and REST connectors, an unscoped authenticated session can configure event ingestion and optional outbound forwarding in a single step:

- `GET /api/servers/:name/events` returns current event/webhook mode (`sep3415_upstream`, `webhook`, or `unconfigured`), active upstream MCP subscriptions, server webhook URLs (never secrets), matching outbound subscriptions, recent `upstream.event` entries, provider signature hints, and copyable MCP `events/poll` / `mcpfs events watch` snippets.
- `POST /api/servers/:name/events/setup` (optional body `{ mode?: "auto" | "sep3415" | "webhook", uri?, createNewWebhook?, callbackUrl?, callbackLabel? }`) requires the server to be `ready` with a valid grant:
  - For remote MCP servers advertising `io.modelcontextprotocol/events` (SEP-3415), it discovers and subscribes automatically with an encrypted `whsec_` signing secret and renewal alarm.
  - Otherwise (REST connectors and non-SEP-3415 MCP servers), it idempotently reuses an existing server webhook or creates a new signed webhook (`/api/webhooks/upstream/:server/:id`) returning its **one-time `webhookSecret`** (stored encrypted at rest).
    - The provider (e.g. GitHub) never registers this webhook for you: create the webhook in the provider console using the returned URL and paste the `webhookSecret` into its signing-secret field. GitHub only sends `X-Hub-Signature-256: sha256=<hex HMAC-SHA256(secret, rawBody)>` when a secret is configured on its side; a delivery without a valid signature returns `401 {"error":"Invalid webhook signature"}`.
    - `POST /api/webhooks/:id/secret` (optional body `{ secret? }`, `mcpfs events webhooks rotate-secret <id> [--secret <value>]`) rotates the signing secret **in place** without changing the webhook URL. With no body it generates a fresh `whsec_…` secret; pass `secret` to adopt the exact value configured in the provider. The response returns the new secret once; update the provider's signing-secret field immediately, as deliveries signed with the old secret are rejected.
  - When `callbackUrl` is provided, it also upserts a durable outbound subscription in `event_subscriptions` (`topics: ["upstream"]`, `filters: { servers: [name] }`) with automatic retries.
- `POST /api/servers/:name/events/test` emits a live `webhook.test` event (`upstream.event`) through `account_events`, WebSocket `/api/events`, outbound subscriptions, and MCP `events/poll` / `events/subscribe`.

The Web UI exposes this directly from **OAuth Apps** (after Connect All and on connected app cards), **MCP Servers** (server detail drawer), and **Settings → Webhooks & MCP events**. CLI parity is available via `mcpfs events setup <server>`, `mcpfs events status <server>`, and `mcpfs events test <server>`.

Deliver `POST` JSON objects to the returned URL with Standard Webhooks v1 headers:

```text
Content-Type: application/json
webhook-id: <stable delivery ID reused for retries>
webhook-timestamp: <Unix seconds>
webhook-signature: v1,<base64 HMAC-SHA256>
```

Decode the `whsec_` secret's base64 suffix as the HMAC key. Sign the exact bytes of `<webhook-id>.<webhook-timestamp>.<raw request body>`. The five-minute timestamp tolerance applies even to retries; re-sign an old retry with a fresh timestamp but the same delivery ID. Bodies are capped at 65,536 bytes. Invalid signatures, timestamps, content types and JSON objects are rejected before publication.

Public ingress resolves the account from its tenant subdomain, never sender-supplied identity headers. Only exact loopback hosts support the generated `?account=` local-example routing parameter. Always use the returned `webhookUrl`.

Subscribe or poll using existing MCP methods on `/mcp`:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "events/poll",
  "params": {
    "name": "upstream.event",
    "arguments": {"server": "incoming:orders", "eventType": "incoming.order.created"},
    "cursor": "seq:0"
  }
}
```

`events/subscribe` uses those same arguments and the existing `delivery: {mode:"webhook", url, secret}` contract. In production that callback requires the existing HTTPS/endpoint-verification safeguards; the example uses loopback only. Save returned cursors for replay; replay is subject to existing event retention/truncation rules. Polling without a cursor establishes the current head rather than returning past events.

## Guarantees and limits

- One account-scoped, durable event per `(source ID, delivery ID)` within the **24-hour dedup window**. Dedup, replay history, and existing durable subscription queues commit together. Live callbacks retain their existing at-least-once behavior; consumers deduplicate by event ID.
- Public replay remains capped at seven days / the newest 1,000 events. Durable callback payloads survive that pruning independently, across restart and retry, until neither delivery engine references them. Queue payload storage can therefore exceed the public replay cap; terminal delivery rows retain payloads through their existing diagnostic-retention window. Upgrades preserve still-available payloads for existing queues. Payloads already lost to historical pruning cannot be reconstructed: affected rows become explicit terminal diagnostics (`Stored event payload missing` / SEP `stored_event_missing`), not silent queue deletions.
- At most **64 sources** per account, including revoked tombstones, and **4,096 unexpired delivery IDs**. Capacity exhaustion rejects new deliveries rather than evicting retry protection.
- Source attribution is reserved as `incoming:<name>`; it cannot impersonate a configured MCP connector. Existing server-scope filtering applies. A session scoped only to other servers cannot observe these events or manage sources.
- Only bounded metadata is published: source identity/name, byte count, stable delivery identity and a safe event-type label. A JSON body's lowercase `type` label becomes `incoming.<type>`; unsupported labels fall back to `incoming.event`. Raw fields, text, URLs, authorization/cookie headers, and sender instructions are **not** forwarded or executed. This is notification ingestion, not lossless payload storage.
- Revocation destroys the stored source secret. Source names/identities are not recycled; create a differently named source to replace one.

This is a local implementation/acceptance example, not external-provider, production-launch, release, or deployment approval.
