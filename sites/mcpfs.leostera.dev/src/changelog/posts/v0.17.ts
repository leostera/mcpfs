import type { ReleasePost } from '../types.ts';

export const V0_17: ReleasePost = {
  slug: 'v0.17',
  version: '0.17.0',
  tag: 'v0.17.0',
  prevTag: 'v0.16.0',
  date: '2026-12-23',
  dateLabel: 'Dec. 23, 2026',
  title: 'SEP-3415 MCP Events, FTS5 tool search, and official brand logos',
  summary:
    'mcpfs 0.17.0 implements the full SEP-3415 (io.modelcontextprotocol/events) server and upstream relay client with Standard Webhooks and display metadata, upgrades tool search with full-text FTS5 ranking and fuzzy typo matching, and replaces all hand-drawn catalog SVGs with official brand logos.',
  intro: [
    'mcpfs 0.17.0 turns your mcpfs account into a standards-compliant SEP-3415 MCP Events hub — auto-subscribing to upstream SEP-3415 servers and delivering signed Standard Webhooks events to downstream agents — alongside full-text FTS5 tool search and official brand logos across the catalog.',
    'Upgrade to 0.17.0 with:',
  ],
  installCmd: 'mcpfs upgrade',
  sections: [
    {
      id: 'sep-3415-events',
      heading: 'Full SEP-3415 (io.modelcontextprotocol/events) server and upstream relay',
      blocks: [
        {
          kind: 'p',
          text: 'mcpfs now advertises `io.modelcontextprotocol/events` on `/mcp` with `events/list`, `events/poll`, `events/subscribe`, and `events/unsubscribe`, delivering signed Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>`, `X-MCP-Subscription-Id`) with safe watermark cursors, secret-rotation grace windows, and automatic retry backoff.',
        },
        {
          kind: 'p',
          text: 'On the upstream side, `mcpfs sync` now auto-detects `io.modelcontextprotocol/events` on connected MCP servers, publishes `/.well-known/mcp-webhook-receiver.json` on your tenant subdomain, auto-subscribes to webhook-capable events, verifies incoming Standard Webhooks deliveries and challenges at `/api/webhooks/sep3415/:server/:id`, and relays them straight into `upstream.event`.',
        },
        {
          kind: 'bullets',
          items: [
            '**Display metadata passthrough:** Preserves sanitized `_meta["io.modelcontextprotocol/display"]` badges from upstream servers and emits structured display metadata on native mcpfs events.',
            '**Durable event history & upstream notifications:** Adds a 7-day durable event log, outbound HTTP event webhooks (`/api/events/subscriptions` & `/api/events/history`), and upstream MCP SSE notification capture (`notifications/resources/updated` & `notifications/tools/list_changed`).',
            '**Inspect upstream subscriptions:** Check live upstream SEP-3415 subscriptions, cursors, and expiry anytime via `GET /api/events/upstream`.',
          ],
        },
      ],
    },
    {
      id: 'fts5-tool-search',
      heading: 'Full-text FTS5 tool search with typo tolerance',
      blocks: [
        {
          kind: 'p',
          text: 'Both hosted `search_tools` and the projected local `searchTools()` helper now rank tools with stemmed full-text FTS5 + trigram indexing, camelCase and snake_case tokenization, BM25 relevance weighting, multi-word OR fallback, and bounded typo matching.',
        },
      ],
    },
    {
      id: 'official-brand-logos',
      heading: 'Official brand logos across all apps and connectors',
      blocks: [
        {
          kind: 'p',
          text: 'Replaced every hand-drawn fallback SVG across all 409 curated apps and 10 REST connectors (including Gmail, Google Calendar, Google Drive, Spotify, Strava, and Hetzner Cloud) with official brand logos served from `cdn.mcpfs.xyz/logos/*`.',
        },
      ],
    },
  ],
};
