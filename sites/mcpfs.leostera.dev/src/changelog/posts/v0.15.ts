import type { ReleasePost } from '../types.ts';

export const V0_15: ReleasePost = {
  slug: 'v0.15',
  version: '0.15.0',
  tag: 'v0.15.0',
  prevTag: 'v0.14.0',
  date: '2026-12-14',
  dateLabel: 'Dec. 14, 2026',
  title: 'Upstream MCP Resources and cleaner sync output',
  summary:
    'mcpfs 0.15.0 discovers and projects upstream MCP resources and URI templates into typed TypeScript modules, proxies live resource reads through your local daemon, and polishes mcpfs sync and status output.',
  intro: [
    'Until now, syncing a connected MCP server projected its tools into TypeScript bindings, while any resources or URI templates the server exposed stayed out of reach. In mcpfs 0.15.0, connected servers that advertise MCP resources get first-class TypeScript modules right alongside their tools.',
    'Upgrade to 0.15.0 with:',
  ],
  installCmd: 'mcpfs upgrade',
  sections: [
    {
      id: 'upstream-resources',
      heading: 'Typed bindings for upstream MCP resources',
      blocks: [
        {
          kind: 'p',
          text: 'When you run `mcpfs sync`, servers that advertise `capabilities.resources` now emit a `servers/<name>/resources.ts` module next to their tools. Static resources, URI templates, and live `listResources()`, `listResourceTemplates()`, and `readResource(uri)` helpers are ready to import — including typed reader functions generated from each URI template.',
        },
        {
          kind: 'code',
          lang: 'ts',
          caption: 'Reading a live terminal screen or asset from a connected MCP server',
          code: `import {
  listResourceTemplates,
  readAxoAccountFile,
  readTerminalScreen,
} from "/Users/Shared/mcpfs/servers/axo/resources.ts";

const templates = await listResourceTemplates();
const [screen] = await readTerminalScreen({ terminalId });
const [asset] = await readAxoAccountFile({ sha256 });`,
        },
        {
          kind: 'p',
          text: 'Reads flow through the local `mcpfsd` Unix socket (`POST /resources`) to your Worker (`POST /api/resources`), using the same per-device server allowlists, OAuth token refresh, and secret redaction as tool calls — with no extra tokens or environment variables needed on disk.',
        },
      ],
    },
    {
      id: 'cli-polish',
      heading: 'Cleaner sync output and outdated daemon detection',
      blocks: [
        {
          kind: 'bullets',
          items: [
            '**Clean TTY line wrapping in `mcpfs sync`:** Live progress lines now render cleanly without duplicate error lines or scrambled newlines when servers report failures.',
            '**Outdated daemon warnings in `mcpfs status`:** If you upgrade the CLI while an older `mcpfsd` daemon is still running in the background, `mcpfs status` now tells you right away so a quick `mcpfs restart` brings the mount up to date.',
            '**Lighter `servers/<name>/index.ts`:** Server index metadata now records `resourceCount` and `resourceTemplates` instead of duplicating large static resource lists, keeping index imports small for agents.',
          ],
        },
      ],
    },
  ],
};
