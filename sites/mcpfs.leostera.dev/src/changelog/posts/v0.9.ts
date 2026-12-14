import type { ReleasePost } from '../types.ts';

export const V0_9: ReleasePost = {
  slug: 'v0.9',
  version: '0.9.0',
  tag: 'v0.9.0',
  prevTag: 'v0.8.0',
  date: '2026-12-10',
  dateLabel: 'Dec. 10, 2026',
  title: 'Isolated per-server sync resilience',
  summary:
    'mcpfs 0.9.0 isolates per-server discovery and sync failures so one unreachable or misconfigured upstream MCP server can never block syncing the rest of your account.',
  intro: [
    'mcpfs 0.9.0 hardens account synchronization so every connected MCP server syncs independently. If a single upstream server times out or needs re-authentication, all other servers keep projecting fresh TypeScript wrappers without interruption.',
  ],
  installCmd: 'npm install -g mcpfs-cli@0.9.0',
  sections: [
    {
      id: 'isolated-sync',
      heading: 'Per-server failure isolation',
      blocks: [
        {
          kind: 'bullets',
          items: [
            '**Fault-isolated sync:** Individual server discovery errors are surfaced per server in the dashboard and CLI without aborting sync for healthy servers.',
            '**Accurate auth attribution:** Upstream authentication errors are scoped strictly to the failing server instead of leaking across sibling connectors.',
          ],
        },
      ],
    },
  ],
};
