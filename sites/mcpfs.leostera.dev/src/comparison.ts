import { esc } from './html.ts';
import { paintCode } from './sessions.ts';

export type SupportLevel = 'yes' | 'no';

export interface FolderSpec {
  readonly path: string;
  readonly summary: string;
}

export interface RuntimeSpec {
  readonly title: string;
  readonly detail: string;
}

export interface SafetyItem {
  readonly title: string;
  readonly detail: string;
}

export interface CapabilityRow {
  readonly capability: string;
  readonly mounted: SupportLevel;
  readonly hosted: SupportLevel;
  readonly direct: SupportLevel;
}

export interface TreeFile {
  readonly id: string;
  readonly name: string;
  readonly folder: 'servers' | 'skills' | 'workspace';
  readonly path: string;
  readonly kindLabel: string;
  readonly mode: 'Read-only' | 'Read-write';
  readonly content: string;
}

interface TreeBranch {
  readonly value: string;
  readonly name: string;
  readonly children: readonly (TreeBranch | TreeFile)[];
}

export const TREE_FILES: readonly TreeFile[] = [
  {
    id: 'linear-index',
    name: 'index.ts',
    folder: 'servers',
    path: '/Users/Shared/mcpfs/servers/linear/index.ts',
    kindLabel: 'TypeScript',
    mode: 'Read-only',
    content: `export { listIssues } from "./listIssues.ts";
export { createIssue } from "./createIssue.ts";

import { listIssues } from "./listIssues.ts";
import { createIssue } from "./createIssue.ts";

export default { listIssues, createIssue };`,
  },
  {
    id: 'linear-list',
    name: 'listIssues.ts',
    folder: 'servers',
    path: '/Users/Shared/mcpfs/servers/linear/listIssues.ts',
    kindLabel: 'TypeScript',
    mode: 'Read-only',
    content: `import { callTool } from "../../client.ts";

export interface ListIssuesInput {
  team: string;
  priority?: 1 | 2 | 3 | 4;
  limit?: number;
}

export interface Issue {
  identifier: string;
  title: string;
  priority: number;
  state: string;
}

export async function listIssues(input: ListIssuesInput): Promise<Issue[]> {
  return callTool("linear", "list_issues", input);
}`,
  },
  {
    id: 'linear-create',
    name: 'createIssue.ts',
    folder: 'servers',
    path: '/Users/Shared/mcpfs/servers/linear/createIssue.ts',
    kindLabel: 'TypeScript',
    mode: 'Read-only',
    content: `import { callTool } from "../../client.ts";

export interface CreateIssueInput {
  team: string;
  title: string;
  description?: string;
  priority?: 1 | 2 | 3 | 4;
}

export async function createIssue(input: CreateIssueInput) {
  return callTool("linear", "create_issue", input);
}`,
  },
  {
    id: 'github-index',
    name: 'index.ts',
    folder: 'servers',
    path: '/Users/Shared/mcpfs/servers/github/index.ts',
    kindLabel: 'TypeScript',
    mode: 'Read-only',
    content: `import { callTool } from "../../client.ts";

export async function listPullRequests(input: { repo: string }) {
  return callTool("github", "list_pull_requests", input);
}

export default { listPullRequests };`,
  },
  {
    id: 'skill-md',
    name: 'SKILL.md',
    folder: 'skills',
    path: '/Users/Shared/mcpfs/skills/triage-urgent/SKILL.md',
    kindLabel: 'Markdown',
    mode: 'Read-write',
    content: `# Triage Urgent Issues

Use this skill whenever asked to review urgent engineering work.

1. Use codemode to run ./run.ts and fetch P1/P2 Linear issues for ENG.
2. Save the digest inside the active workspace/ folder.
3. Summarize blockers before opening any new issues.`,
  },
  {
    id: 'skill-run',
    name: 'run.ts',
    folder: 'skills',
    path: '/Users/Shared/mcpfs/skills/triage-urgent/run.ts',
    kindLabel: 'TypeScript',
    mode: 'Read-write',
    content: `import { writeFile } from "node:fs/promises";
import linear from "../../servers/linear/index.ts";

const urgent = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);

const md = urgent.map((i) => \`- [\${i.identifier}] \${i.title}\`).join("\\n");
await writeFile("/Users/Shared/mcpfs/workspace/eng-sprint-42/digest.md", md);
return urgent.length;`,
  },
  {
    id: 'ws-digest',
    name: 'digest.md',
    folder: 'workspace',
    path: '/Users/Shared/mcpfs/workspace/eng-sprint-42/digest.md',
    kindLabel: 'Markdown',
    mode: 'Read-write',
    content: `# ENG Sprint 42 — Urgent Issues

- [ENG-412] Fix webhook retry backoff on 429 responses
- [ENG-419] Rotate staging signing key before Friday deploy
- [ENG-423] Investigate p99 latency spike on EU edge`,
  },
  {
    id: 'ws-timeline',
    name: 'timeline.md',
    folder: 'workspace',
    path: '/Users/Shared/mcpfs/workspace/incident-881/timeline.md',
    kindLabel: 'Markdown',
    mode: 'Read-write',
    content: `# Incident 881 Timeline

- 14:02 UTC — Alert triggered for elevated 5xx rate
- 14:07 UTC — Rolled back edge route config to 8f31c0a
- 14:11 UTC — Error rate returned to baseline`,
  },
];

function byId(id: string): TreeFile {
  const file = TREE_FILES.find((f) => f.id === id);
  if (!file) throw new Error(`Missing tree file ${id}`);
  return file;
}

const TREE_BRANCHES: readonly TreeBranch[] = [
  {
    value: 'servers',
    name: 'servers',
    children: [
      {
        value: 'servers/linear',
        name: 'linear',
        children: [byId('linear-index'), byId('linear-list'), byId('linear-create')],
      },
      {
        value: 'servers/github',
        name: 'github',
        children: [byId('github-index')],
      },
    ],
  },
  {
    value: 'skills',
    name: 'skills',
    children: [
      {
        value: 'skills/triage-urgent',
        name: 'triage-urgent',
        children: [byId('skill-md'), byId('skill-run')],
      },
    ],
  },
  {
    value: 'workspace',
    name: 'workspace',
    children: [
      {
        value: 'workspace/eng-sprint-42',
        name: 'eng-sprint-42',
        children: [byId('ws-digest')],
      },
      {
        value: 'workspace/incident-881',
        name: 'incident-881',
        children: [byId('ws-timeline')],
      },
    ],
  },
];

const DEFAULT_EXPANDED = [
  'servers',
  'servers/linear',
  'servers/github',
  'skills',
  'skills/triage-urgent',
  'workspace',
  'workspace/eng-sprint-42',
  'workspace/incident-881',
].join(',');

export const FOLDERS: readonly FolderSpec[] = [
  {
    path: 'servers/',
    summary:
      'Read-only typed TypeScript modules generated from each connected MCP server. Every tool update is a Git diff you can review or pin.',
  },
  {
    path: 'skills/',
    summary:
      'Read-write folder where agents save reusable scripts and SKILL.md guides that sync across every machine and sandbox.',
  },
  {
    path: 'workspace/<name>/',
    summary:
      'Every folder you mkdir becomes its own isolated Git repository — browse them in the /workspaces table and edit them directly in the full-bleed Monaco IDE at /w/<name> (⌘P Quick Open, ⌘S secret-scanned save, Markdown preview, and commit history).',
  },
];

export const RUNTIMES: readonly RuntimeSpec[] = [
  {
    title: '409+ MCP servers & REST connectors',
    detail:
      'Search 409+ live-verified remote MCP servers by category with multi-account support on /mcp_servers, or connect OAuth 2.0 & API-key REST APIs (Gmail, Google Calendar, Drive, Spotify, Strava, GitHub REST, Discord, Slack, Hetzner, Wise, or custom APIs) as typed MCP tools with strict host allowlisting.',
  },
  {
    title: 'Local coding agents',
    detail:
      'Pi, Claude Code, Codex, and Cursor mount /Users/Shared/mcpfs/ and execute typed server modules via codemode — or git clone in Linux and CI.',
  },
  {
    title: 'Cloud Code Mode (/mcp)',
    detail:
      'Connect https://<username>.mcpfs.xyz/mcp (OAuth 2.1) for search_tools, describe_tool, call_tool, and run_code — running multi-tool JS scripts (mcpfs.<server>.<tool>(args)) in an isolated zero-egress cloud sandbox with full act_… audit logging.',
  },
  {
    title: 'Cloud agents & providers',
    detail:
      'Connect Cloudflare, Claude, and OpenAI / Codex once in Settings → Providers (encrypted in your account vault), then launch scoped cloud agents via the 4-step /agents/new wizard.',
  },
  {
    title: 'Workspaces IDE & Activity log',
    detail:
      'Edit files in /w/<name> (Monaco editor, nested folder tree, multi-tab editing, ⌘P Quick Open, ⌘S secret-scanned save), filter /activity by device:, server:, tool:, or status:error, scope servers/skills/workspaces on /access, and inspect any call at /activity/act_….',
  },
  {
    title: 'Install, migrate & self-host CLI',
    detail:
      'Install globally via npm install -g mcpfs-cli or cargo install mcpfs so mcpfs stays on $PATH. Migrate existing MCP configs from Claude Code, Claude Desktop, Cursor, Codex, VS Code, Windsurf, Pi, and OpenCode via mcpfs setup or mcpfs migrate, manage the mount with mcpfs daemon start|stop|restart|status|logs, install skills with mcpfs skill --install, or self-host with mcpfs create-worker.',
  },
];

export const SAFETY_ITEMS: readonly SafetyItem[] = [
  {
    title: 'Encrypted in the cloud',
    detail: 'Upstream OAuth tokens, REST connector credentials, and AI provider keys stay encrypted in the cloud with auto-refresh — never in local config files, env vars, or Git.',
  },
  {
    title: 'Zero-egress sandboxes & host allowlists',
    detail: 'Cloud Code Mode (run_code) executes with zero outbound network access, and REST connectors enforce strict host allowlists and runtime secret redaction on every response.',
  },
  {
    title: 'Keychain & secret-scanned saves',
    detail: 'Your local device token lives in macOS Keychain, and edits in skills/, workspace/, and the /w/<name> IDE are scanned for leaked keys before saving or syncing.',
  },
  {
    title: 'Searchable /activity & 1-click revocation',
    detail: 'Filter metadata-only act_… call logs by device, server, tool, agent, or status on /activity, configure per-device/client/agent server, skill, and workspace access on /access, and revoke sessions immediately on /access and /settings.',
  },
];

export const CAPABILITIES: readonly CapabilityRow[] = [
  { capability: 'Execute MCP & REST tools as typed TypeScript via codemode', mounted: 'yes', hosted: 'no', direct: 'no' },
  { capability: 'Run multi-tool JS in an isolated cloud sandbox (run_code)', mounted: 'yes', hosted: 'yes', direct: 'no' },
  { capability: '409+ verified MCPs + OAuth 2.0 & API-key REST connectors', mounted: 'yes', hosted: 'yes', direct: 'no' },
  { capability: 'Keep OAuth, connector & provider keys encrypted in the cloud', mounted: 'yes', hosted: 'yes', direct: 'no' },
  { capability: 'Share skills/, isolated workspace/ repos & /w/<name> IDE', mounted: 'yes', hosted: 'yes', direct: 'no' },
  { capability: 'Searchable act_… /activity log & 1-click device revocation', mounted: 'yes', hosted: 'yes', direct: 'no' },
];

const CHEVRON_ICON =
  '<svg class="chev-icon" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5"/></svg>';

function isBranch(node: TreeBranch | TreeFile): node is TreeBranch {
  return 'children' in node;
}

function renderTreeNodes(
  nodes: readonly (TreeBranch | TreeFile)[],
  indent: string,
  level: number,
  defaultId: string,
): string {
  return nodes
    .map((node) => {
      if (isBranch(node)) {
        return `${indent}<ui-tree-item value="${esc(node.value)}">
${indent}  <ui-tree-item-label data-branch data-level="${level}"><ui-tree-item-indicator data-expanded>${CHEVRON_ICON}</ui-tree-item-indicator><span class="ico-folder" aria-hidden="true"></span><span>${esc(node.name)}</span></ui-tree-item-label>
${indent}  <ui-tree-group>
${renderTreeNodes(node.children, `${indent}    `, level + 1, defaultId)}
${indent}  </ui-tree-group>
${indent}</ui-tree-item>`;
      }
      const selectedAttr = node.id === defaultId ? ' data-selected' : '';
      return `${indent}<ui-tree-item value="${esc(node.id)}" data-file-path="${esc(node.path)}" data-file-name="${esc(node.name)}" data-file-kind="${esc(node.kindLabel)}" data-file-mode="${esc(node.mode)}" data-file-folder="${node.folder}">
${indent}  <ui-tree-item-label data-level="${level}"${selectedAttr}><span class="ico-file" aria-hidden="true"></span><span>${esc(node.name)}</span></ui-tree-item-label>
${indent}</ui-tree-item>`;
    })
    .join('\n');
}

function renderCodeLines(content: string): string {
  return paintCode(content)
    .split('\n')
    .map(
      (line, index) =>
        `<div class="ql-line"><span class="ln" aria-hidden="true">${index + 1}</span><span class="src">${line || ' '}</span></div>`,
    )
    .join('');
}

function renderPathSegments(path: string): string {
  return path
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => `<span>${esc(segment)}</span>`)
    .join('<span class="sep" aria-hidden="true">›</span>');
}

export function renderFileExplorer(): string {
  const defaultId = 'linear-list';
  const activeFile = byId(defaultId);

  const panels = TREE_FILES.map((file) => {
    const selected = file.id === defaultId;
    return `          <div class="ql-code" data-ql-panel="${esc(file.id)}"${selected ? '' : ' hidden'}>${renderCodeLines(file.content)}</div>`;
  }).join('\n');

  return `    <div class="finder">
      <div class="finder-toolbar">
        <div class="finder-lights" aria-hidden="true"><i class="r"></i><i class="y"></i><i class="g"></i></div>
        <span class="finder-title">mcpfs</span>
        <span class="finder-perm" data-finder-mode>${esc(activeFile.mode)}</span>
      </div>
      <div class="finder-body">
        <aside class="finder-sidebar" aria-label="Finder locations">
          <div class="finder-group">Locations</div>
          <div class="finder-loc" data-active="true"><span class="ico-vol" aria-hidden="true"></span><span>mcpfs</span></div>
          <div class="finder-group">Folders</div>
          <button type="button" class="finder-jump" data-active="true" data-jump-file="linear-list" data-jump-folder="servers" data-jump-expand="servers,servers/linear"><span class="ico-folder" aria-hidden="true"></span><span>servers</span></button>
          <button type="button" class="finder-jump" data-active="false" data-jump-file="skill-md" data-jump-folder="skills" data-jump-expand="skills,skills/triage-urgent"><span class="ico-folder" aria-hidden="true"></span><span>skills</span></button>
          <button type="button" class="finder-jump" data-active="false" data-jump-file="ws-digest" data-jump-folder="workspace" data-jump-expand="workspace,workspace/eng-sprint-42"><span class="ico-folder" aria-hidden="true"></span><span>workspace</span></button>
        </aside>
        <div class="finder-list">
          <ui-tree data-finder-tree aria-label="/Users/Shared/mcpfs/ files" default-expanded="${DEFAULT_EXPANDED}" default-value="${defaultId}" activation="automatic">
${renderTreeNodes(TREE_BRANCHES, '            ', 1, defaultId)}
          </ui-tree>
        </div>
        <div class="finder-preview">
          <div class="ql-head">
            <strong data-finder-name>${esc(activeFile.name)}</strong>
            <span data-finder-kind>${esc(activeFile.kindLabel)}</span>
          </div>
          <div class="ql-body">
${panels}
          </div>
        </div>
      </div>
      <div class="finder-pathbar" data-finder-pathbar>${renderPathSegments(activeFile.path)}</div>
    </div>`;
}

function renderCell(level: SupportLevel, us: boolean): string {
  const classes = [level, us ? 'us' : ''].filter(Boolean).join(' ');
  const glyph = level === 'yes' ? '✓' : '—';
  const label = level === 'yes' ? 'supported' : 'not supported';
  return `<td class="${classes}"><span aria-hidden="true">${glyph}</span><span class="sr">${label}</span></td>`;
}

export function renderFolders(): string {
  const rows = FOLDERS.map(
    (folder) => `      <div class="detail-row">
        <dt><code>${esc(folder.path)}</code></dt>
        <dd>${esc(folder.summary)}</dd>
      </div>`,
  ).join('\n');
  return `    <dl class="detail-list">\n${rows}\n    </dl>`;
}

export function renderRuntimes(): string {
  const rows = RUNTIMES.map(
    (item) => `      <div class="detail-row">
        <dt>${esc(item.title)}</dt>
        <dd>${esc(item.detail)}</dd>
      </div>`,
  ).join('\n');
  return `    <dl class="detail-list">\n${rows}\n    </dl>`;
}

export function renderSafetyList(): string {
  const rows = SAFETY_ITEMS.map(
    (item) => `      <div class="detail-row">
        <dt>${esc(item.title)}</dt>
        <dd>${esc(item.detail)}</dd>
      </div>`,
  ).join('\n');
  return `    <dl class="detail-list">\n${rows}\n    </dl>`;
}

export function comparisonTable(): string {
  const rows = CAPABILITIES.map(
    (row) => `      <tr>
        <th scope="row">${esc(row.capability)}</th>
        ${renderCell(row.mounted, true)}
        ${renderCell(row.hosted, false)}
        ${renderCell(row.direct, false)}
      </tr>`,
  ).join('\n');

  return `    <div class="table-wrap">
      <table class="caps">
        <thead>
          <tr>
            <th scope="col">Capability</th>
            <th scope="col" class="us">/Users/Shared/mcpfs/</th>
            <th scope="col">/mcp URL</th>
            <th scope="col">Direct MCP</th>
          </tr>
        </thead>
        <tbody>
${rows}
        </tbody>
      </table>
    </div>`;
}
