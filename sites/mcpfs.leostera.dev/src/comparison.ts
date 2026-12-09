/**
 * Interactive /Volumes/mcpfs/ file-tree viewer + editor, folder guide, secret-safety summary,
 * and comparison table shown on mcpfs.leostera.dev.
 */
import { esc } from './html.ts';
import { paintCode } from './sessions.ts';

export type SupportLevel = 'yes' | 'no';

export interface FolderSpec {
  readonly path: string;
  readonly summary: string;
}

export interface SafetyItem {
  readonly title: string;
  readonly detail: string;
}

export interface CapabilityRow {
  readonly capability: string;
  readonly mounted: SupportLevel;
  readonly cloned: SupportLevel;
  readonly direct: SupportLevel;
}

export interface TreeFile {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly mode: 'read-only' | 'read-write';
  readonly depth: number;
  readonly content: string;
}

export type TreeEntry =
  | { readonly kind: 'dir'; readonly name: string; readonly depth: number }
  | { readonly kind: 'file'; readonly file: TreeFile };

export const TREE_FILES: readonly TreeFile[] = [
  {
    id: 'linear-index',
    name: 'index.ts',
    path: '/Volumes/mcpfs/servers/linear/index.ts',
    mode: 'read-only',
    depth: 2,
    content: `export { listIssues } from "./listIssues.ts";
export { createIssue } from "./createIssue.ts";

import { listIssues } from "./listIssues.ts";
import { createIssue } from "./createIssue.ts";

export default { listIssues, createIssue };`,
  },
  {
    id: 'linear-list',
    name: 'listIssues.ts',
    path: '/Volumes/mcpfs/servers/linear/listIssues.ts',
    mode: 'read-only',
    depth: 2,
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
    path: '/Volumes/mcpfs/servers/linear/createIssue.ts',
    mode: 'read-only',
    depth: 2,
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
    id: 'cfdocs-index',
    name: 'index.ts',
    path: '/Volumes/mcpfs/servers/cfdocs/index.ts',
    mode: 'read-only',
    depth: 2,
    content: `import { callTool } from "../../client.ts";

export async function searchDocs(input: { query: string }) {
  return callTool("cfdocs", "search_docs", input);
}

export default { searchDocs };`,
  },
  {
    id: 'skill-md',
    name: 'SKILL.md',
    path: '/Volumes/mcpfs/skills/triage-urgent/SKILL.md',
    mode: 'read-write',
    depth: 2,
    content: `# Triage Urgent Issues

Use this skill whenever asked to review urgent engineering work.

1. Run ./run.ts to fetch P1/P2 Linear issues for ENG.
2. Save the digest inside the active workspace/ folder.
3. Summarize blockers before opening any new issues.`,
  },
  {
    id: 'skill-run',
    name: 'run.ts',
    path: '/Volumes/mcpfs/skills/triage-urgent/run.ts',
    mode: 'read-write',
    depth: 2,
    content: `import { writeFile } from "node:fs/promises";
import linear from "../../servers/linear";

const urgent = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);

const md = urgent.map((i) => \`- [\${i.identifier}] \${i.title}\`).join("\\n");
await writeFile("/Volumes/mcpfs/workspace/eng-sprint-42/digest.md", md);`,
  },
  {
    id: 'ws-digest',
    name: 'digest.md',
    path: '/Volumes/mcpfs/workspace/eng-sprint-42/digest.md',
    mode: 'read-write',
    depth: 2,
    content: `# ENG Sprint 42 — Urgent Issues

- [ENG-412] Fix webhook retry backoff on 429 responses
- [ENG-419] Rotate staging signing key before Friday deploy
- [ENG-423] Investigate p99 latency spike on EU edge`,
  },
  {
    id: 'ws-timeline',
    name: 'timeline.md',
    path: '/Volumes/mcpfs/workspace/incident-881/timeline.md',
    mode: 'read-write',
    depth: 2,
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

export const TREE_ENTRIES: readonly TreeEntry[] = [
  { kind: 'dir', name: 'servers/', depth: 0 },
  { kind: 'dir', name: 'linear/', depth: 1 },
  { kind: 'file', file: byId('linear-index') },
  { kind: 'file', file: byId('linear-list') },
  { kind: 'file', file: byId('linear-create') },
  { kind: 'dir', name: 'cfdocs/', depth: 1 },
  { kind: 'file', file: byId('cfdocs-index') },
  { kind: 'dir', name: 'skills/', depth: 0 },
  { kind: 'dir', name: 'triage-urgent/', depth: 1 },
  { kind: 'file', file: byId('skill-md') },
  { kind: 'file', file: byId('skill-run') },
  { kind: 'dir', name: 'workspace/', depth: 0 },
  { kind: 'dir', name: 'eng-sprint-42/', depth: 1 },
  { kind: 'file', file: byId('ws-digest') },
  { kind: 'dir', name: 'incident-881/', depth: 1 },
  { kind: 'file', file: byId('ws-timeline') },
];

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
      'Every folder you mkdir becomes its own isolated Git repository with independent history, ready to clone or fork for parallel tasks.',
  },
];

export const SAFETY_ITEMS: readonly SafetyItem[] = [
  {
    title: 'Zero credentials on disk',
    detail: 'Upstream OAuth tokens and API keys never live in local config files, env vars, or Git.',
  },
  {
    title: 'Scrubbed responses',
    detail: 'Accidental secrets are stripped from tool responses and errors before they ever reach an agent.',
  },
  {
    title: 'Pre-commit leak checks',
    detail: 'Edits in skills/ and workspace/ are scanned for leaked keys before anything syncs.',
  },
];

export const CAPABILITIES: readonly CapabilityRow[] = [
  { capability: 'Import MCP tools as typed TypeScript', mounted: 'yes', cloned: 'yes', direct: 'no' },
  { capability: 'Keep OAuth tokens & API keys off your machine', mounted: 'yes', cloned: 'yes', direct: 'no' },
  { capability: 'Review upstream tool changes as git diff', mounted: 'yes', cloned: 'yes', direct: 'no' },
  { capability: 'Share skills/ across machines and sandboxes', mounted: 'yes', cloned: 'yes', direct: 'no' },
  { capability: 'Isolated Git repo per workspace/ folder', mounted: 'yes', cloned: 'yes', direct: 'no' },
  { capability: 'No per-agent MCP config required', mounted: 'yes', cloned: 'yes', direct: 'no' },
];

function renderNumberedCode(content: string): string {
  const highlighted = paintCode(content).split('\n');
  return highlighted
    .map(
      (line, index) =>
        `<span class="code-line"><span class="ln" aria-hidden="true">${index + 1}</span><span>${line || ' '}</span></span>`,
    )
    .join('\n');
}

export function renderFileExplorer(): string {
  const defaultId = 'linear-list';
  const sidebarItems = TREE_ENTRIES.map((entry) => {
    if (entry.kind === 'dir') {
      return `        <div class="tree-dir d${entry.depth}" aria-hidden="true"><span class="chev">▾</span>${esc(entry.name)}</div>`;
    }
    const { file } = entry;
    const selected = file.id === defaultId;
    return `        <button type="button" class="tree-file d${file.depth}" role="tab" id="file-tab-${file.id}" aria-controls="file-panel-${file.id}" aria-selected="${selected}" tabindex="${selected ? 0 : -1}" data-file-path="${esc(file.path)}" data-file-mode="${esc(file.mode)}">${esc(file.name)}</button>`;
  }).join('\n');

  const activeFile = byId(defaultId);

  const panels = TREE_FILES.map((file) => {
    const selected = file.id === defaultId;
    return `        <pre class="tree-code" role="tabpanel" id="file-panel-${file.id}" aria-labelledby="file-tab-${file.id}"${selected ? '' : ' hidden'}><code>${renderNumberedCode(file.content)}</code></pre>`;
  }).join('\n');

  return `    <div class="tree-viewer">
      <div class="tree-bar">
        <div class="tree-bar-dots" aria-hidden="true"><i></i><i></i><i></i></div>
        <span class="tree-path" data-tree-path>${esc(activeFile.path)}</span>
        <span class="tree-mode" data-tree-mode>${esc(activeFile.mode)}</span>
      </div>
      <div class="tree-body">
        <div class="tree-sidebar" role="tablist" aria-orientation="vertical" aria-label="/Volumes/mcpfs/ files">
          <div class="tree-root" aria-hidden="true">/Volumes/mcpfs/</div>
${sidebarItems}
        </div>
        <div class="tree-editor">
${panels}
        </div>
      </div>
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
        ${renderCell(row.cloned, false)}
        ${renderCell(row.direct, false)}
      </tr>`,
  ).join('\n');

  return `    <div class="table-wrap">
      <table class="caps">
        <thead>
          <tr>
            <th scope="col">Capability</th>
            <th scope="col" class="us">/Volumes/mcpfs/</th>
            <th scope="col">git clone</th>
            <th scope="col">Direct MCP</th>
          </tr>
        </thead>
        <tbody>
${rows}
        </tbody>
      </table>
    </div>`;
}
