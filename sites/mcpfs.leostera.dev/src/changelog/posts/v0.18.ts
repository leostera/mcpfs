import type { ReleasePost } from '../types.ts';

export const V0_18: ReleasePost = {
  slug: 'v0.18',
  version: '0.18.0',
  tag: 'v0.18.0',
  prevTag: 'v0.17.0',
  date: '2026-12-31',
  dateLabel: 'Dec. 31, 2026',
  title: '895 catalog servers, OAuth Apps, incoming webhooks, and native MCP skills',
  summary:
    'mcpfs 0.18.0 ships 482 new verified MCP servers for a total of 895, adds an account OAuth Apps registry with one-step events and webhook setup, exposes native skills and workspace tools over MCP, and makes Google presets read-first with scoped consent.',
  intro: [
    'mcpfs 0.18.0 is the largest release since 0.17: the curated catalog grows to 895 verified remote MCP servers, the web app gains linked detail pages and an OAuth Apps management surface, and the MCP server now exposes native skills, workspace tools, and conditional deletes.',
    'Upgrade to 0.18.0 with:',
  ],
  installCmd: 'mcpfs upgrade',
  sections: [
    {
      id: 'catalog-expansion',
      heading: '482 new verified MCP servers (895 total)',
      blocks: [
        {
          kind: 'p',
          text: 'The directory now lists 895 verified remote MCP servers. Each new entry keeps its live endpoint, maps to one of the nine catalog categories, collapses auth to OAuth, instant, or bearer, and ships with a normalized title, synthesized badge and color, and a single-line description.',
        },
        {
          kind: 'bullets',
          items: [
            '**Runtime-verified discovery:** Rows were only accepted when the product\'s real OAuth discovery resolves a usable authorization server, or when they are genuinely instant or bearer endpoints.',
            '**Quality gate:** 64 candidates were held back — 20 with unresolved OAuth discovery, 14 needing vendor-registered OAuth clients, 10 requiring non-Bearer auth or extra headers, 7 Google BYO-client rows, 6 access-gated upstreams, 3 with third-party-only evidence, 2 with unknown auth, 1 undocumented, and 1 per-tenant placeholder URL. The full 546-to-482 funnel is committed at `docs/qa/wave3-catalog-gate.json`.',
            '**Badges until logos publish:** New rows set `logoUrl: ""` and render their synthesized badge, matching existing badge-until-published entries; a logo is only served once its asset is uploaded to `cdn.mcpfs.xyz`.',
          ],
        },
        {
          kind: 'links',
          items: [
            { label: 'Wave-3 catalog gate artifact', href: 'https://github.com/leostera/mcpfs/blob/main/docs/qa/wave3-catalog-gate.json' },
          ],
        },
      ],
    },
    {
      id: 'oauth-apps',
      heading: 'OAuth Apps registry and one-step events setup',
      blocks: [
        {
          kind: 'p',
          text: 'A new account-scoped OAuth Apps registry stores your own OAuth client credentials, resolves them when connecting catalog servers, and powers a guided connect-all flow in the web app.',
        },
        {
          kind: 'bullets',
          items: [
            '**Credential reuse:** Register an OAuth app once, then reuse it across every server that accepts the same client.',
            '**Connect-all flow:** OAuth Apps tracks app connection targets and walks you through connecting each one, with compact summaries and linked connection detail sections.',
            '**One-step events and webhooks:** `mcpfs events setup|status|test <server>` — or "Set up events" in OAuth Apps, server detail pages, and Settings — auto-subscribes SEP-3415 upstream MCP events when available, or idempotently provisions a signed webhook with a one-time encrypted secret and a live test event.',
          ],
        },
      ],
    },
    {
      id: 'incoming-webhooks',
      heading: 'Signed incoming webhooks and durable event sources',
      blocks: [
        {
          kind: 'p',
          text: 'Incoming HTTP webhooks now cross a signed boundary and land as durable account-scoped event sources, so third-party services can wake your agents without polling.',
        },
        {
          kind: 'bullets',
          items: [
            '**Standard Webhooks signatures:** Incoming deliveries are verified before they are recorded.',
            '**Durable sources:** Each source is account-scoped, replayable, and subscribable from the same event stream as MCP resources.',
          ],
        },
      ],
    },
    {
      id: 'mcp-native',
      heading: 'Native skills, workspace tools, and conditional deletes',
      blocks: [
        {
          kind: 'p',
          text: 'The MCP surface itself grew: skills and workspace files are now exposed as native tools, deletions support `ifMatch` preconditions, and `skills/list` is path-scoped.',
        },
        {
          kind: 'bullets',
          items: [
            '**Native skills and workspace tools:** Agents can list, read, and write mounted skills and workspace files without shelling out.',
            '**Conditional delete:** Delete calls accept an `ifMatch` precondition so concurrent edits fail loudly instead of clobbering.',
            '**Raw result mode:** Companion MCP content is preserved by default, with an opt-in raw result mode for clients that want the untransformed payload.',
          ],
        },
      ],
    },
    {
      id: 'google-presets',
      heading: 'Read-first Google presets with scoped consent',
      blocks: [
        {
          kind: 'p',
          text: 'Google connections now start from fixed-scope, read-first presets, with scoped Google Cloud project and API presets and per-file consent when writing Sheets values.',
        },
        {
          kind: 'bullets',
          items: [
            '**Least-privilege defaults:** Presets request read scopes first; writes are an explicit, separate grant.',
            '**Per-file consent:** Writing Google Sheets values prompts for consent on the specific file rather than blanket access.',
          ],
        },
      ],
    },
    {
      id: 'web-detail-pages',
      heading: 'Linked detail pages across the web app',
      blocks: [
        {
          kind: 'p',
          text: 'The web app replaces the server drawer with linkable detail pages and adds detail navigation for skills and workspaces, so every server, skill, and workspace has a URL you can share or bookmark.',
        },
      ],
    },
    {
      id: 'groceries-acceptance',
      heading: 'Groceries adapter and single-command offline acceptance',
      blocks: [
        {
          kind: 'p',
          text: 'The groceries integration gains a bounded, read-only UK/EU MCP adapter plus an offline `doctor` and MCP self-test, and the repo now ships one command that runs the whole offline integration acceptance suite.',
        },
        {
          kind: 'bullets',
          items: [
            '**Bounded adapter:** Read-only UK/EU grocery search and product lookups behind the same MCP surface.',
            '**Offline doctor:** `groceries doctor` and an MCP self-test verify the adapter without network access.',
            '**`node scripts/offline-acceptance.mjs`:** Typechecks, unit tests, groceries checks, Maps readiness, and SemGuard in one run.',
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
