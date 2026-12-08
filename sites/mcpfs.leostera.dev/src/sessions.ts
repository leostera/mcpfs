/**
 * Real walkthrough sessions grounded in mcpfs's CLI, projector, and native macOS volume mounter.
 */
import { esc } from './html.ts';

export interface Session {
  readonly id: string;
  readonly title: string;
  readonly look: 'terminal' | 'editor';
  readonly name: string;
  readonly caption: string;
  readonly text: string;
}

export const SESSIONS: readonly Session[] = [
  {
    id: 'sync',
    title: 'mcpfs add & sync',
    look: 'terminal',
    name: 'Configure once',
    caption: 'group remote MCP servers into a Pack on Cloudflare; secrets stay in a Durable Object, never in Git.',
    text: `$ mcpfs add dev cfdocs https://docs.mcp.cloudflare.com/mcp
Configured pack "dev" (1 server(s)):
  - cfdocs       https://docs.mcp.cloudflare.com/mcp

$ mcpfs add dev internal https://mcp.internal.example/mcp \\
    --header "Authorization=Bearer $UPSTREAM_TOKEN" \\
    --static docs://welcome --sync
Configured pack "dev" (2 server(s)):
  - cfdocs       https://docs.mcp.cloudflare.com/mcp
  - internal     https://mcp.internal.example/mcp [auth headers]
Synced "dev" -> mcpfs/dev (committed, commit 7a4c91e03b12)
  2 servers | 6 tools | 2 static + 1 dynamic resources | 1 templates | 1 skills | 29 files`,
  },
  {
    id: 'diff',
    title: 'git diff HEAD~1..HEAD',
    look: 'editor',
    name: 'Diff every schema',
    caption: 'upstream tool & skill changes land as real Git commits you can inspect and pin by SHA.',
    text: `# Every tool wrapper carries its JSON Schema offline — zero secrets in Git.
diff --git a/tools/echo b/tools/echo
--- a/tools/echo
+++ b/tools/echo
@@ -8,6 +8,10 @@
 #   "properties": {
 #     "message": {
 #       "type": "string"
+#     },
+#     "uppercase": {
+#       "type": "boolean",
+#       "description": "Return the message in uppercase"
 #     }
 #   },
 #   "required": ["message"]`,
  },
  {
    id: 'mount',
    title: 'mcpfs mount dev',
    look: 'terminal',
    name: 'Mount natively',
    caption: 'built-in macOS loopback NFSv3 with zero sudo, zero macFUSE, and zero Docker — or git clone anywhere.',
    text: `$ mcpfs mount dev
Mounted "dev" at /Users/leo/mcpfs/dev
  commit:  7a4c91e03b12
  hydrate: true (ttl 1s)
  try:     ls /Users/leo/mcpfs/dev
           /Users/leo/mcpfs/dev/search

$ mcpfs status
dev            mounted  commit=7a4c91e03b12 mount=/Users/leo/mcpfs/dev (pid 48210)`,
  },
  {
    id: 'hydrate',
    title: '~/mcpfs/dev',
    look: 'terminal',
    name: 'Live cat hydration',
    caption: 'static docs and SKILL.md read from Git; dynamic sentinels and URI templates hydrate live on cat.',
    text: `$ head -n 3 ~/mcpfs/dev/skills/incident-triage/SKILL.md
# Incident Triage Skill
Use tools/search_cloudflare_documentation and resources/records/team/:id
before paging an on-call engineer.

$ cat ~/mcpfs/dev/resources/records/status
{"status":"ok","version":"2","ticks":14}

$ cat ~/mcpfs/dev/resources/records/team/42
{"id":"42","name":"Artifacts Core","oncall":"@leostera"}`,
  },
  {
    id: 'tools',
    title: 'tools & live refresh',
    look: 'terminal',
    name: 'Run tools & refresh',
    caption: 'offline --help with JSON Schema, authenticated calls via Cloudflare, and live SIGHUP commit swaps.',
    text: `$ ~/mcpfs/dev/search --tools cloudflare
tool	tools/search_cloudflare_documentation	Search Cloudflare developer docs

$ ~/mcpfs/dev/tools/echo --help
tool: echo (server: internal)
schema: {"type":"object","properties":{"message":{"type":"string"},"uppercase":{"type":"boolean"}}}

$ ~/mcpfs/dev/tools/echo --message "native macos volume" --uppercase true
NATIVE MACOS VOLUME

$ mcpfs refresh dev --sync
Synced "dev" -> mcpfs/dev (committed, commit c91e4f820a5d)
  refreshed mounted volume at /Users/leo/mcpfs/dev`,
  },
];

/** Highlight terminal prompts, diff lines, comments, and quoted strings safely. */
export function paint(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const escaped = esc(line);
      if (line.startsWith('$ ')) {
        return `<span class="p">$</span> ${esc(line.slice(2))}`;
      }
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('@@')) {
        return `<span class="d">${escaped}</span>`;
      }
      if (line.startsWith('+#') || line.startsWith('+')) {
        return `<span class="add">${escaped}</span>`;
      }
      if (line.startsWith('-#') || line.startsWith('-')) {
        return `<span class="del">${escaped}</span>`;
      }
      if (line.startsWith('#')) {
        return `<span class="c">${escaped}</span>`;
      }
      if (/^\s{2}(commit:|hydrate:|try:|refreshed|- |\d+ servers)/.test(line)) {
        return `<span class="d">${escaped}</span>`;
      }
      return escaped.replace(/&quot;[^&]*&quot;/g, (quoted) => `<span class="s">${quoted}</span>`);
    })
    .join('\n');
}
