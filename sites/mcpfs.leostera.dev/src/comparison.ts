/**
 * Interactive macOS Finder lookalike for /Volumes/mcpfs/, folder guide, agent runtime overview,
 * security summary, and comparison table shown on mcpfs.leostera.dev.
 */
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
    folder: 'servers',
    path: '/Volumes/mcpfs/servers/linear/index.ts',
    kindLabel: 'TypeScript',
    mode: 'Read-only',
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
    folder: 'servers',
    path: '/Volumes/mcpfs/servers/linear/listIssues.ts',
    kindLabel: 'TypeScript',
    mode: 'Read-only',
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
    folder: 'servers',
    path: '/Volumes/mcpfs/servers/linear/createIssue.ts',
    kindLabel: 'TypeScript',
    mode: 'Read-only',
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
    id: 'github-index',
    name: 'index.ts',
    folder: 'servers',
    path: '/Volumes/mcpfs/servers/github/index.ts',
    kindLabel: 'TypeScript',
    mode: 'Read-only',
    depth: 2,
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
    path: '/Volumes/mcpfs/skills/triage-urgent/SKILL.md',
    kindLabel: 'Markdown',
    mode: 'Read-write',
    depth: 2,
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
    path: '/Volumes/mcpfs/skills/triage-urgent/run.ts',
    kindLabel: 'TypeScript',
    mode: 'Read-write',
    depth: 2,
    content: `import { writeFile } from "node:fs/promises";
import linear from "../../servers/linear/index.ts";

const urgent = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);

const md = urgent.map((i) => \`- [\${i.identifier}] \${i.title}\`).join("\\n");
await writeFile("/Volumes/mcpfs/workspace/eng-sprint-42/digest.md", md);
return urgent.length;`,
  },
  {
    id: 'ws-digest',
    name: 'digest.md',
    folder: 'workspace',
    path: '/Volumes/mcpfs/workspace/eng-sprint-42/digest.md',
    kindLabel: 'Markdown',
    mode: 'Read-write',
    depth: 2,
    content: `# ENG Sprint 42 — Urgent Issues

- [ENG-412] Fix webhook retry backoff on 429 responses
- [ENG-419] Rotate staging signing key before Friday deploy
- [ENG-423] Investigate p99 latency spike on EU edge`,
  },
  {
    id: 'ws-timeline',
    name: 'timeline.md',
    folder: 'workspace',
    path: '/Volumes/mcpfs/workspace/incident-881/timeline.md',
    kindLabel: 'Markdown',
    mode: 'Read-write',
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
  { kind: 'dir', name: 'servers', depth: 0 },
  { kind: 'dir', name: 'linear', depth: 1 },
  { kind: 'file', file: byId('linear-index') },
  { kind: 'file', file: byId('linear-list') },
  { kind: 'file', file: byId('linear-create') },
  { kind: 'dir', name: 'github', depth: 1 },
  { kind: 'file', file: byId('github-index') },
  { kind: 'dir', name: 'skills', depth: 0 },
  { kind: 'dir', name: 'triage-urgent', depth: 1 },
  { kind: 'file', file: byId('skill-md') },
  { kind: 'file', file: byId('skill-run') },
  { kind: 'dir', name: 'workspace', depth: 0 },
  { kind: 'dir', name: 'eng-sprint-42', depth: 1 },
  { kind: 'file', file: byId('ws-digest') },
  { kind: 'dir', name: 'incident-881', depth: 1 },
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

export const RUNTIMES: readonly RuntimeSpec[] = [
  {
    title: 'Local coding agents',
    detail:
      'Pi, Claude Code, Codex, and Cursor mount /Volumes/mcpfs/ and execute typed server modules via codemode — or git clone in Linux and CI.',
  },
  {
    title: 'Hosted & mobile agents',
    detail:
      'Managed Agents, Grokbot, Claude Desktop/iOS, and ChatGPT connect one personal MCP URL — https://<username>.mcpfs.xyz/mcp — with search_tools, describe_tool, call_tool, server management, workspaces, and audit_log.',
  },
  {
    title: '1-click /apps dashboard',
    detail:
      'Open https://<username>.mcpfs.xyz/apps to connect Linear, GitHub, Sentry, Stripe, Notion, Figma, Hugging Face, or custom MCPs in one click.',
  },
];

export const SAFETY_ITEMS: readonly SafetyItem[] = [
  {
    title: 'Encrypted in the cloud',
    detail: 'Upstream OAuth tokens and API keys stay encrypted in the cloud — never in local config files, env vars, or Git.',
  },
  {
    title: 'Runtime response redaction',
    detail: 'Accidental secrets are scrubbed from tool responses and errors before they ever reach an agent.',
  },
  {
    title: 'Keychain & pre-commit scans',
    detail: 'Your local device token lives in macOS Keychain, and edits in skills/ and workspace/ are scanned for leaked keys before syncing.',
  },
  {
    title: '1-click revocation & activity log',
    detail: 'Inspect metadata-only tool activity and revoke any device immediately from your /apps page.',
  },
];

export const CAPABILITIES: readonly CapabilityRow[] = [
  { capability: 'Execute MCP tools as typed TypeScript via codemode', mounted: 'yes', hosted: 'no', direct: 'no' },
  { capability: 'One single MCP URL for hosted & mobile agents', mounted: 'yes', hosted: 'yes', direct: 'no' },
  { capability: 'Keep OAuth tokens & API keys encrypted in the cloud', mounted: 'yes', hosted: 'yes', direct: 'no' },
  { capability: 'Review upstream tool changes as git diff', mounted: 'yes', hosted: 'yes', direct: 'no' },
  { capability: 'Share skills/ and isolated workspace/ repos everywhere', mounted: 'yes', hosted: 'yes', direct: 'no' },
  { capability: '1-click device revocation & metadata activity log', mounted: 'yes', hosted: 'yes', direct: 'no' },
];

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

  const listItems = TREE_ENTRIES.map((entry) => {
    if (entry.kind === 'dir') {
      return `          <div class="finder-dir d${entry.depth}" aria-hidden="true"><span class="chev">▾</span><span class="ico-folder"></span><span>${esc(entry.name)}</span></div>`;
    }
    const { file } = entry;
    const selected = file.id === defaultId;
    return `          <button type="button" class="finder-file d${file.depth}" role="tab" id="file-tab-${file.id}" aria-controls="file-panel-${file.id}" aria-selected="${selected}" tabindex="${selected ? 0 : -1}" data-file-path="${esc(file.path)}" data-file-name="${esc(file.name)}" data-file-kind="${esc(file.kindLabel)}" data-file-mode="${esc(file.mode)}" data-file-folder="${file.folder}"><span class="ico-file" aria-hidden="true"></span><span>${esc(file.name)}</span></button>`;
  }).join('\n');

  const panels = TREE_FILES.map((file) => {
    const selected = file.id === defaultId;
    return `          <div class="ql-code" role="tabpanel" id="file-panel-${file.id}" aria-labelledby="file-tab-${file.id}"${selected ? '' : ' hidden'}>${renderCodeLines(file.content)}</div>`;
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
          <div class="finder-loc active"><span class="ico-vol" aria-hidden="true"></span><span>mcpfs</span></div>
          <div class="finder-group">Folders</div>
          <button type="button" class="finder-jump active" data-jump-file="file-tab-linear-list" data-jump-folder="servers"><span class="ico-folder" aria-hidden="true"></span><span>servers</span></button>
          <button type="button" class="finder-jump" data-jump-file="file-tab-skill-md" data-jump-folder="skills"><span class="ico-folder" aria-hidden="true"></span><span>skills</span></button>
          <button type="button" class="finder-jump" data-jump-file="file-tab-ws-digest" data-jump-folder="workspace"><span class="ico-folder" aria-hidden="true"></span><span>workspace</span></button>
        </aside>
        <div class="finder-list" role="tablist" aria-orientation="vertical" aria-label="/Volumes/mcpfs/ files">
${listItems}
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
            <th scope="col" class="us">/Volumes/mcpfs/</th>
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
