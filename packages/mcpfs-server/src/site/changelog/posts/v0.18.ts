import type { ReleasePost } from '../types.js';

export const V0_18: ReleasePost = {
  slug: 'v0.18',
  version: '0.18.0',
  tag: 'v0.18.0',
  prevTag: 'v0.17.0',
  date: '2026-12-31',
  dateLabel: 'Dec. 31, 2026',
  title: '895+ catalog servers, gated discovery, and OAuth reliability fixes',
  summary:
    'mcpfs 0.18.0 more than doubles the curated catalog to 895+ verified remote MCP servers, adds a quality gate for wave-3 discovery, and fixes OAuth replacement lifecycles and Exa sign-in.',
  intro: [
    'mcpfs 0.18.0 ships the largest catalog expansion yet: 482 newly verified remote MCP servers, taking the curated directory past 895 entries across all nine categories — every row checked against the runtime OAuth discovery path before it shipped.',
    'Upgrade to 0.18.0 with:',
  ],
  installCmd: 'mcpfs upgrade',
  sections: [
    {
      id: 'catalog-expansion',
      heading: '482 new verified MCP servers',
      blocks: [
        {
          kind: 'p',
          text: 'The directory now lists 895+ verified remote MCP servers. Each new entry keeps its live endpoint, maps to one of the nine catalog categories, collapses auth to OAuth, instant, or bearer, and ships with a normalized title, synthesized badge and color, and a single-line description.',
        },
        {
          kind: 'bullets',
          items: [
            '**Runtime-verified discovery:** Rows were only accepted when the product\'s real OAuth discovery resolves a usable authorization server, or when they are genuinely instant or bearer endpoints.',
            '**Quality gate:** 64 candidates were held back — 20 with unresolved OAuth discovery, 14 needing vendor-registered OAuth clients, 10 requiring non-Bearer auth or extra headers, 7 Google BYO-client rows, 6 access-gated upstreams, 3 with third-party-only evidence, 2 with unknown auth, 1 undocumented, and 1 per-tenant placeholder URL.',
            '**No missing logos:** New rows use the `cdn.mcpfs.xyz` fallback and render their synthesized badge until an asset is published.',
          ],
        },
      ],
    },
    {
      id: 'oauth-reliability',
      heading: 'OAuth replacement and sign-in fixes',
      blocks: [
        {
          kind: 'p',
          text: 'OAuth re-authorization now preserves active keys while staging a replacement, commits replacements through the pending profile lifecycle, and starts Exa OAuth before anonymous MCP probes.',
        },
        {
          kind: 'bullets',
          items: [
            '**Active keys preserved:** Staging an OAuth replacement no longer drops a working connection.',
            '**Pending profile lifecycle:** OAuth replacements commit through the same staged lifecycle as first-time connections.',
            '**Exa sign-in:** Exa now starts OAuth before any anonymous MCP probe, so the sign-in prompt appears immediately.',
          ],
        },
      ],
    },
  ],
};
