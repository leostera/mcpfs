/**
 * Comparison table and projected tree layout shown on mcpfs.leostera.dev.
 */
import { esc } from './html.ts';

export type SupportLevel = 'yes' | 'some' | 'no';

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

export const CAPABILITIES: readonly CapabilityRow[] = [
  {
    capability: 'Secrets stay off laptops & out of Git',
    summary: 'Upstream headers live only in a durability-backed Durable Object',
    mounted: { level: 'yes', label: 'supported', detail: 'DO-backed gateway' },
    cloned: { level: 'yes', label: 'supported', detail: 'DO-backed gateway' },
    direct: { level: 'no', label: 'not supported', detail: 'local env & JSON' },
  },
  {
    capability: 'Review upstream changes as git diff',
    summary: 'Every sync compiles tools, resources & skills into a commit',
    mounted: { level: 'yes', label: 'supported', detail: 'commit per sync' },
    cloned: { level: 'yes', label: 'supported', detail: 'commit per sync' },
    direct: { level: 'no', label: 'not supported', detail: 'live mutable list' },
  },
  {
    capability: 'Pin agents to an exact commit SHA',
    summary: 'Reproducible tool schemas and SKILL.md files in CI & prod',
    mounted: { level: 'yes', label: 'supported', detail: 'Artifacts HEAD' },
    cloned: { level: 'yes', label: 'supported', detail: 'git checkout <sha>' },
    direct: { level: 'no', label: 'not supported', detail: 'always latest' },
  },
  {
    capability: 'Offline --help, JSON Schema & ./search',
    summary: 'Agents inspect tools and search catalogs without network calls',
    mounted: { level: 'yes', label: 'supported', detail: 'embedded in scripts' },
    cloned: { level: 'yes', label: 'supported', detail: 'embedded in scripts' },
    direct: { level: 'no', label: 'not supported', detail: 'requires live RPC' },
  },
  {
    capability: 'Live cat on dynamic resources & URI templates',
    summary: 'cat resources/records/team/42 hydrates on read',
    mounted: { level: 'yes', label: 'supported', detail: 'NFSv3 hydration' },
    cloned: { level: 'some', label: 'partial', detail: 'run sentinel script' },
    direct: { level: 'no', label: 'not supported', detail: 'MCP resources/read' },
  },
  {
    capability: 'Zero sudo, zero macFUSE, zero Docker',
    summary: 'No kernel extensions, system extensions, or root mounts',
    mounted: { level: 'yes', label: 'supported', detail: 'macOS mount_nfs' },
    cloned: { level: 'yes', label: 'supported', detail: 'plain Git anywhere' },
    direct: { level: 'yes', label: 'supported', detail: 'no mount layer' },
  },
  {
    capability: 'Swap to a new commit without remounting',
    summary: 'SIGHUP hot-reloads the mounted tree after mcpfs sync',
    mounted: { level: 'yes', label: 'supported', detail: 'live SIGHUP swap' },
    cloned: { level: 'some', label: 'partial', detail: 'git pull' },
    direct: { level: 'no', label: 'not supported', detail: 'reconnect client' },
  },
];

export const TREE_LINES: readonly { readonly line: string; readonly comment?: string }[] = [
  { line: '~/mcpfs/dev/' },
  { line: '├── search', comment: 'offline search across tools, resources & skills' },
  { line: '├── mcpfs.json', comment: 'catalog metadata (zero secrets)' },
  { line: '├── tools/' },
  { line: '│   ├── echo', comment: 'executable script; offline --help + JSON Schema' },
  { line: '│   └── search_cloudflare_docs' },
  { line: '├── resources/' },
  { line: '│   ├── docs/welcome', comment: 'static snapshot committed in Git' },
  { line: '│   ├── records/status', comment: 'dynamic sentinel — hydrates live on cat' },
  { line: '│   └── records/team/:id', comment: 'URI template — cat .../team/42 hydrates live' },
  { line: '├── skills/' },
  { line: '│   └── incident-triage/SKILL.md', comment: 'versioned skill files for agents' },
  { line: '└── .mcpfs/' },
  { line: '    ├── gateway', comment: 'gateway URL (tokens stay out of Git)' },
  { line: '    └── call', comment: 'shared authenticated invocation helper' },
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
            <th scope="col" class="us">mcpfs mount<small>macOS loopback NFSv3</small></th>
            <th scope="col">git clone<small>Linux, CI &amp; sandboxes</small></th>
            <th scope="col">Direct MCP<small>per-laptop JSON config</small></th>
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
