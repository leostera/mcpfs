/**
 * Folder guide, /Volumes/mcpfs/ layout tree, secret-safety summary, and clean comparison table
 * shown on mcpfs.leostera.dev.
 */
import { esc } from './html.ts';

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

export const TREE_LINES: readonly { readonly line: string; readonly comment?: string }[] = [
  { line: '/Volumes/mcpfs/' },
  { line: '├── servers/', comment: 'read-only typed TypeScript modules' },
  { line: '│   ├── linear/' },
  { line: '│   │   ├── index.ts', comment: 'import linear from "/Volumes/mcpfs/servers/linear"' },
  { line: '│   │   ├── listIssues.ts' },
  { line: '│   │   └── createIssue.ts' },
  { line: '│   └── cfdocs/' },
  { line: '│       └── index.ts' },
  { line: '├── skills/', comment: 'read-write scripts and SKILL.md synced everywhere' },
  { line: '│   └── triage-urgent/' },
  { line: '│       ├── SKILL.md' },
  { line: '│       └── run.ts' },
  { line: '└── workspace/', comment: 'isolated Git repository per folder' },
  { line: '    ├── eng-sprint-42/' },
  { line: '    └── incident-881/' },
];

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

export function renderTree(): string {
  const padWidth = 28;
  return TREE_LINES.map(({ line, comment }) => {
    if (!comment) return esc(line);
    const pad = ' '.repeat(Math.max(2, padWidth - line.length));
    return `${esc(line)}${pad}<span class="c"># ${esc(comment)}</span>`;
  }).join('\n');
}
