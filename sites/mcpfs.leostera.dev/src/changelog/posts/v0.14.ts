import type { ReleasePost } from '../types.ts';

export const V0_14: ReleasePost = {
  slug: 'v0.14',
  version: '0.14.0',
  tag: 'v0.14.0',
  prevTag: 'v0.13.0',
  date: '2026-12-14',
  dateLabel: 'Dec. 14, 2026',
  title: 'Live parallel sync progress, faster mount refreshes, and 1Password space support',
  summary:
    'mcpfs 0.14.0 streams live per-server progress and tool diffs during mcpfs sync, parallelizes local mount refreshes, and supports spaces inside 1Password op:// secret references.',
  intro: [
    'mcpfs 0.14.0 upgrades the everyday `mcpfs sync` experience from a single blocking spinner into a live, parallel per-server status view with exact tool counts and diffs, alongside faster local refreshes and cleaner 1Password secret reference parsing.',
    'Upgrade to 0.14.0 with:',
  ],
  installCmd: 'mcpfs upgrade',
  sections: [
    {
      id: 'live-sync',
      heading: 'Live parallel per-server progress in mcpfs sync',
      blocks: [
        {
          kind: 'p',
          text: 'Running `mcpfs sync` now streams real-time events as each connected MCP server finishes discovering in parallel. Each server gets its own live spinner that resolves in place with its tool count, newly added or removed tools, or a concise reason and fix command if it failed.',
        },
        {
          kind: 'code',
          lang: 'terminal',
          caption: 'Live parallel per-server sync output with tool diffs',
          code: `$ mcpfs sync
 ✓ axo          — 18 tools
 ✓ linear       — 12 tools (+3 new)
 ✗ cloudbuild   — protected by Cloudflare Access
 ▲ Synced 2/3 servers in /Users/Shared/mcpfs — 1 failed

   cloudbuild  mcpfs add cloudbuild https://cloudbuild.example/mcp --cf-access`,
        },
      ],
    },
    {
      id: 'mount-and-1password',
      heading: 'Faster local mount refreshes and 1Password op:// spaces',
      blocks: [
        {
          kind: 'bullets',
          items: [
            '**Concurrent local mount refresh:** Refreshing skills, home, and workspace repositories now runs in parallel after server sync, and the local daemon allows long-running refreshes to finish cleanly instead of timing out at 30 seconds.',
            '**1Password `op://` references with spaces:** Pasting vault, item, section, or field names containing spaces (such as `op://Private/Spock Cloud/CF-Access-Client-Id` or `Bearer "op://Private/Spock Cloud/API Token"`) now resolves the full reference instead of truncating at the first space.',
          ],
        },
      ],
    },
  ],
};
