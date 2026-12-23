import type { ReleasePost } from '../types.js';

export const V0_16: ReleasePost = {
  slug: 'v0.16',
  version: '0.16.0',
  tag: 'v0.16.0',
  prevTag: 'v0.15.0',
  date: '2026-12-22',
  dateLabel: 'Dec. 22, 2026',
  title: 'Signed webhooks, real-time events, elicitations, and OAuth CIMD',
  summary:
    'mcpfs 0.16.0 adds signed upstream webhooks with live event streaming via mcpfs events watch, interactive MCP elicitation bridging, per-call RPC timeouts and authenticated file uploads, and OAuth Client ID Metadata Documents.',
  intro: [
    'mcpfs 0.16.0 brings real-time push workflows to your connected MCP servers — from signed upstream webhooks and interactive elicitations to per-call timeouts, same-origin file uploads, and zero-registration OAuth Client ID Metadata Documents.',
    'Upgrade to 0.16.0 with:',
  ],
  installCmd: 'mcpfs upgrade',
  sections: [
    {
      id: 'webhooks-and-events',
      heading: 'Signed upstream webhooks and mcpfs events watch',
      blocks: [
        {
          kind: 'p',
          text: 'You can now register signed upstream webhook endpoints on your account and stream incoming events directly to local agents or terminal sessions with `mcpfs events watch`.',
        },
        {
          kind: 'code',
          lang: 'sh',
          caption: 'Watching live account and webhook events from the CLI',
          code: `mcpfs events watch`,
        },
        {
          kind: 'p',
          text: 'Webhook URLs automatically target your tenant subdomain origin even when configured via the apex domain, and fan out over WebSockets to connected clients.',
        },
      ],
    },
    {
      id: 'elicitations',
      heading: 'Interactive MCP elicitation bridge',
      blocks: [
        {
          kind: 'p',
          text: 'When an upstream MCP server sends a Streamable HTTP SSE `elicitation/create` request mid-tool-call, mcpfs now bridges it over WebSockets so local sessions and the CLI can inspect and respond cleanly.',
        },
      ],
    },
    {
      id: 'oauth-and-rpc',
      heading: 'OAuth CIMD, RPC timeouts, and same-origin uploads',
      blocks: [
        {
          kind: 'bullets',
          items: [
            '**OAuth Client ID Metadata Documents (CIMD):** Publishes `/oauth/client.json` and automatically uses it when an upstream MCP server advertises `client_id_metadata_document_supported: true` per the MCP 2025-11-25 Authorization spec.',
            '**Per-call RPC `timeoutMs`:** Generated tool bindings now accept `{ timeoutMs }` on individual calls so long-running upstream tools can run without hitting short defaults.',
            '**Authenticated same-origin file uploads:** Added upload support through the local client helper so agents can pass files cleanly to connected servers.',
            '**Faster repository inspection:** Adopted native ref listing and path-scoped tree reads with clean fallbacks and fixed log queries when no ref is specified.',
          ],
        },
      ],
    },
  ],
};
