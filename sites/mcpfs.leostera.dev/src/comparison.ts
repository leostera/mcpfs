/**
 * The 3 Artifacts-backed folders, projected /Volumes/mcpfs/ layout, Varlock-grade secret safety
 * invariants, and comparison table shown on mcpfs.leostera.dev.
 */
import { esc } from './html.ts';

export type SupportLevel = 'yes' | 'some' | 'no';

export interface FolderSpec {
  readonly path: string;
  readonly badge: string;
  readonly summary: string;
}

export interface SafetyBoundary {
  readonly title: string;
  readonly detail: string;
}

export interface CapabilityCell {
  readonly level: SupportLevel;
  readonly label: string;
  readonly detail?: string;
}

export interface CapabilityRow {
  readonly capability: string;
  readonly summary: string;
  readonly mounted: CapabilityCell;
  readonly cloned: CapabilityCell;
  readonly direct: CapabilityCell;
}

export const FOLDERS: readonly FolderSpec[] = [
  {
    path: '/Volumes/mcpfs/servers/',
    badge: 'read-only repo',
    summary:
      'Cloudflare Artifacts repo of typed .ts modules compiled from each MCP server’s JSON Schema. Every schema change is a git diff and pinnable by SHA.',
  },
  {
    path: '/Volumes/mcpfs/skills/',
    badge: 'read-write repo',
    summary:
      'Cloudflare Artifacts repo where agents save reusable TypeScript scripts + SKILL.md that leak-scan and sync across every machine & sandbox.',
  },
  {
    path: '/Volumes/mcpfs/workspace/<folder>/',
    badge: 'repo per mkdir',
    summary:
      'Each folder is its own Cloudflare Artifacts repo: mkdir gives effectively infinite isolated workspace storage with per-task Git history & instant repo.fork().',
  },
];

export const SAFETY_BOUNDARIES: readonly SafetyBoundary[] = [
  {
    title: 'Device token in macOS Keychain',
    detail:
      'Stored exclusively in macOS Keychain — never written as plaintext to disk, dotfiles, or Git.',
  },
  {
    title: 'client.ts -> mcpfsd over local Unix socket',
    detail:
      'Generated server modules call mcpfsd over a local Unix socket; agents never hold tokens or upstream URLs.',
  },
  {
    title: 'AES-GCM in AccountDO + >=12 char scrubbing',
    detail:
      'AccountDO decrypts upstream OAuth/API keys via AES-GCM inside Cloudflare only and scrubs secrets (>=12 chars) from all RPC responses and errors.',
  },
  {
    title: 'Pre-commit leak scanning in mcpfsd',
    detail:
      'Before pushing edits in skills/ or workspace/ to Cloudflare Artifacts, mcpfsd leak-scans staged changes so secrets never enter Git history.',
  },
];

export const CAPABILITIES: readonly CapabilityRow[] = [
  {
    capability: 'Anthropic code-mode TypeScript modules',
    summary: 'Import typed .ts tools & filter in code instead of dumping schemas into context',
    mounted: { level: 'yes', label: 'supported', detail: '/Volumes/mcpfs/servers/' },
    cloned: { level: 'yes', label: 'supported', detail: 'servers/ Git repo' },
    direct: { level: 'no', label: 'not supported', detail: 'schemas in prompt' },
  },
  {
    capability: 'Varlock-grade secret boundary',
    summary: 'Keychain token, Unix socket RPC, Cloudflare AES-GCM & >=12 char scrubbing',
    mounted: { level: 'yes', label: 'supported', detail: 'Keychain + AccountDO' },
    cloned: { level: 'yes', label: 'supported', detail: 'sandbox token + DO' },
    direct: { level: 'no', label: 'not supported', detail: 'local env & JSON' },
  },
  {
    capability: 'Review MCP schema changes as git diff',
    summary: 'Every upstream JSON Schema compiles into a read-only Artifacts commit',
    mounted: { level: 'yes', label: 'supported', detail: 'commit per sync' },
    cloned: { level: 'yes', label: 'supported', detail: 'git checkout <sha>' },
    direct: { level: 'no', label: 'not supported', detail: 'live mutable list' },
  },
  {
    capability: 'Shared read-write skills/ repo',
    summary: 'Agents commit reusable scripts + SKILL.md that sync across machines & sandboxes',
    mounted: { level: 'yes', label: 'supported', detail: 'leak-scanned auto-sync' },
    cloned: { level: 'yes', label: 'supported', detail: 'git pull / push' },
    direct: { level: 'no', label: 'not supported', detail: 'machine-local only' },
  },
  {
    capability: 'Repo-per-folder workspace/<folder>/',
    summary: 'Each mkdir provisions its own Artifacts repo with Git history & instant repo.fork()',
    mounted: { level: 'yes', label: 'supported', detail: 'mkdir -> Artifacts repo' },
    cloned: { level: 'yes', label: 'supported', detail: 'git clone / repo.fork()' },
    direct: { level: 'no', label: 'not supported', detail: 'ephemeral temp dir' },
  },
  {
    capability: 'Zero sudo, zero macFUSE, zero Docker',
    summary: 'One mounted volume on macOS or plain git clone in any Cloudflare Sandbox / CI',
    mounted: { level: 'yes', label: 'supported', detail: '/Volumes/mcpfs/' },
    cloned: { level: 'yes', label: 'supported', detail: 'plain Git anywhere' },
    direct: { level: 'yes', label: 'supported', detail: 'no mount layer' },
  },
];

export const TREE_LINES: readonly { readonly line: string; readonly comment?: string }[] = [
  { line: '/Volumes/mcpfs/' },
  { line: '├── servers/', comment: 'read-only Artifacts repo (typed .ts from MCP JSON Schema)' },
  { line: '│   ├── client.ts', comment: 'calls mcpfsd over local Unix socket (zero secrets)' },
  { line: '│   ├── linear/' },
  { line: '│   │   ├── index.ts', comment: 'import linear from "/Volumes/mcpfs/servers/linear"' },
  { line: '│   │   ├── listIssues.ts', comment: 'typed params & return types; diffable via git diff' },
  { line: '│   │   └── createIssue.ts' },
  { line: '│   └── cfdocs/' },
  { line: '│       └── index.ts' },
  { line: '├── skills/', comment: 'read-write Artifacts repo (syncs across machines & sandboxes)' },
  { line: '│   └── triage-urgent/' },
  { line: '│       ├── SKILL.md', comment: 'reusable agent guide; leak-scanned before commit' },
  { line: '│       └── run.ts', comment: 'composed TypeScript workflow importing ../../servers/' },
  { line: '└── workspace/', comment: 'each folder is its own Cloudflare Artifacts repo' },
  { line: '    ├── eng-sprint-42/', comment: 'mkdir -> isolated Git history + instant repo.fork()' },
  { line: '    │   └── urgent-issues.json' },
  { line: '    └── incident-881/' },
  { line: '        └── timeline.md' },
];

function glyph(level: SupportLevel): string {
  if (level === 'yes') return '✓';
  if (level === 'some') return '◐';
  return '—';
}

function renderCell(cell: CapabilityCell, us: boolean): string {
  const classes = [cell.level, us ? 'us' : ''].filter(Boolean).join(' ');
  const detail = cell.detail ? `<small>${esc(cell.detail)}</small>` : '';
  return `<td class="${classes}"><span aria-hidden="true">${glyph(cell.level)}</span><span class="sr">${esc(cell.label)}</span>${detail}</td>`;
}

export function renderFolders(): string {
  const cards = FOLDERS.map(
    (folder) => `      <article class="folder-card">
        <div class="folder-head">
          <code>${esc(folder.path)}</code>
          <span class="badge">${esc(folder.badge)}</span>
        </div>
        <p>${esc(folder.summary)}</p>
      </article>`,
  ).join('\n');
  return `    <div class="folders">\n${cards}\n    </div>`;
}

export function renderSafetyGrid(): string {
  const items = SAFETY_BOUNDARIES.map(
    (item, index) => `      <div class="safety-item">
        <span class="n" aria-hidden="true">${index + 1}</span>
        <div>
          <h3>${esc(item.title)}</h3>
          <p>${esc(item.detail)}</p>
        </div>
      </div>`,
  ).join('\n');
  return `    <div class="safety-grid">\n${items}\n    </div>`;
}

export function comparisonTable(): string {
  const rows = CAPABILITIES.map(
    (row) => `      <tr>
        <th scope="row">${esc(row.capability)}<small>${esc(row.summary)}</small></th>
        ${renderCell(row.mounted, true)}
        ${renderCell(row.cloned, false)}
        ${renderCell(row.direct, false)}
      </tr>`,
  ).join('\n');

  return `    <div class="scroll">
      <table class="caps">
        <thead>
          <tr>
            <th scope="col">Capability</th>
            <th scope="col" class="us">/Volumes/mcpfs/<small>macOS volume + mcpfsd</small></th>
            <th scope="col">git clone<small>Cloudflare Sandbox &amp; CI</small></th>
            <th scope="col">Direct MCP<small>tool-calling in prompt</small></th>
          </tr>
        </thead>
        <tbody>
${rows}
        </tbody>
      </table>
    </div>`;
}

export function renderTree(): string {
  const padWidth = 30;
  return TREE_LINES.map(({ line, comment }) => {
    if (!comment) return esc(line);
    const pad = ' '.repeat(Math.max(2, padWidth - line.length));
    return `${esc(line)}${pad}<span class="c"># ${esc(comment)}</span>`;
  }).join('\n');
}
