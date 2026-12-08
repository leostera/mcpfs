/**
 * The mcpfs landing page: warm paper, folder-branch mark, 1-click agent onboarding + install,
 * interactive 5-step walkthrough, projected bundle layout, comparison table, and quick start.
 */
import { comparisonTable, renderTree } from './comparison.ts';
import { esc } from './html.ts';
import { AUTHOR_URL, NPM_PACKAGE, NPM_URL, onboardPrompt, ORG_URL, ORIGIN, REPO_URL } from './onboarding.ts';
import { paint, SESSIONS } from './sessions.ts';

const AGENTS = ['pi', 'claude', 'codex', 'opencode'] as const;

export const INSTALLS = [
  { id: 'npm', label: 'npm', cmd: `npm install -g ${NPM_PACKAGE}` },
  { id: 'pnpm', label: 'pnpm', cmd: `pnpm add -g ${NPM_PACKAGE}` },
  { id: 'curl', label: 'curl', cmd: `curl -fsSL ${ORIGIN}/install.sh | sh` },
] as const;

const QUICKSTART = [
  'mcpfs login https://mcpfs.example.com --access',
  'mcpfs add dev cfdocs https://docs.mcp.cloudflare.com/mcp --sync',
  'mcpfs mount dev',
  'ls ~/mcpfs/dev/tools',
];

function renderQuickstart(): string {
  return QUICKSTART.map((cmd) => `<span class="p">$</span> ${esc(cmd)}`).join('\n');
}

export function landing(): string {
  const marks = AGENTS.map(
    (agent) => `<img src="/logos/${agent}.svg" width="22" height="22" alt="">`,
  ).join('');

  const installTabs = INSTALLS.map(
    (item, index) =>
      `<button type="button" class="install-tab" data-install-cmd="${esc(item.cmd)}" aria-pressed="${index === 0}">${esc(item.label)}</button>`,
  ).join('');

  const firstInstall = INSTALLS[0];

  const tabs = SESSIONS.map(
    (session, index) =>
      `<button type="button" role="tab" id="tab-${session.id}" aria-controls="shot-${session.id}" aria-selected="${index === 0}" tabindex="${index === 0 ? 0 : -1}"><span class="n">${index + 1}</span><span><b>${esc(session.name)}</b> ${esc(session.caption)}</span></button>`,
  ).join('\n      ');

  const panels = SESSIONS.map(
    (session, index) =>
      `<figure class="panel ${session.look}" role="tabpanel" id="shot-${session.id}" aria-labelledby="tab-${session.id}"${index === 0 ? '' : ' hidden'}>
        <div class="chrome" aria-hidden="true"><i></i><i></i><i></i><span>${esc(session.title)}</span></div>
        <pre>${paint(session.text)}</pre>
      </figure>`,
  ).join('\n      ');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#faf8f4" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#131615" media="(prefers-color-scheme: dark)">
<meta name="description" content="Turn remote MCP servers into Git-versioned folders and native macOS volumes backed by Cloudflare Artifacts. Zero secrets in Git, zero sudo, zero FUSE.">
<meta property="og:title" content="mcpfs: remote MCP servers as Git folders &amp; native volumes">
<meta property="og:description" content="Configure MCP servers once on Cloudflare. Sync tools, skills, and dynamic resources to Cloudflare Artifacts, then git clone anywhere or mount natively on macOS.">
<meta property="og:url" content="${ORIGIN}">
<link rel="icon" type="image/svg+xml" href="/mcpfs.svg">
<link rel="stylesheet" href="/site.css">
<script src="/site.js" defer></script>
<title>mcpfs: remote MCP servers as Git folders &amp; native volumes</title>
</head>
<body>
<a class="github-link" href="${REPO_URL}" aria-label="mcpfs on GitHub" title="mcpfs on GitHub">
  <svg width="24" height="24" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82A7.65 7.65 0 0 1 8 4.73c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
  </svg>
</a>
<div class="page">
<header class="hero">
  <img class="mark" src="/mcpfs.svg" width="88" height="88" alt="">
  <h1 id="title">mcpfs</h1>
  <p class="tagline">remote MCP servers as Git folders &amp; native volumes</p>
  <p class="description">Group your MCP servers into a Pack once on Cloudflare. Sync compiles tools, skills, and dynamic resources into one Cloudflare Artifacts Git repo — clone it anywhere, or mount it natively on macOS with zero sudo and zero macFUSE.</p>
  <div class="actions">
    <div class="onboard-action">
      <button class="onboard" type="button" data-copy="${esc(onboardPrompt)}" data-toast="Prompt copied: paste it into your agent">
        <span>Onboard your agent</span><span class="marks">${marks}</span>
      </button>
      <p class="copy-toast" role="status" hidden></p>
    </div>
    <div class="install" aria-label="Install mcpfs">
      <div class="install-tabs" role="group" aria-label="Install method">${installTabs}</div>
      <div class="install-cmd-wrap">
        <code class="install-cmd">${esc(firstInstall.cmd)}</code>
        <button type="button" class="install-copy" data-copy="${esc(firstInstall.cmd)}" data-toast="Command copied">Copy</button>
        <p class="copy-toast" role="status" hidden></p>
      </div>
    </div>
    <p class="small">Cloudflare Artifacts · Git-versioned schemas · macOS loopback NFSv3 · zero secrets in Git</p>
  </div>
</header>
<main>
  <section class="section shots" aria-labelledby="walkthrough">
    <h2 id="walkthrough">From remote MCP to native folder</h2>
    <p>Add your upstream servers once, commit their schemas to Cloudflare Artifacts, and let every agent use standard POSIX tools — <code>ls</code>, <code>cat</code>, <code>git diff</code>, and executable scripts.</p>
    <div class="turn">
      <div class="steps" role="tablist" aria-orientation="vertical" aria-label="Walkthrough steps">
      ${tabs}
      </div>
      <div class="screen">
      ${panels}
      </div>
    </div>
  </section>
  <section class="section" aria-labelledby="layout">
    <h2 id="layout">What lives inside a mounted Pack</h2>
    <p>Every Pack syncs into a deterministic directory tree. Multiple servers in a Pack merge cleanly under top-level <code>tools/</code>, <code>resources/</code>, and <code>skills/</code> (disambiguating collisions as <code>server:name</code>), while upstream credentials remain sealed in a <code>durability</code>-backed Durable Object on Cloudflare.</p>
    <pre class="code"><code>${renderTree()}</code></pre>
    <p class="note">Reading static resources and <code>SKILL.md</code> files hits local Git objects directly. Reading dynamic sentinels or URI templates such as <code>resources/records/team/42</code> hydrates live through your Cloudflare gateway with a short configurable TTL.</p>
  </section>
  <section class="section" aria-labelledby="compare">
    <h2 id="compare">Two ways to consume, one source of truth</h2>
    <p>Every Pack compiles into one ordinary Git repository in Cloudflare Artifacts. Mount it natively on macOS for live <code>cat</code> hydration and <code>SIGHUP</code> refreshes, or run plain <code>git clone</code> anywhere else — Linux, CI runners, or ephemeral sandboxes.</p>
${comparisonTable()}
  </section>
  <section class="section" aria-labelledby="quickstart">
    <h2 id="quickstart">Up and mounted in four lines</h2>
    <pre class="code"><code>${renderQuickstart()}</code></pre>
    <p>Authenticate with Cloudflare Access (<code>cloudflared</code>) or a bearer token, add servers to a Pack imperatively with <code>mcpfs add</code> or declaratively with <code>mcpfs apply dev -f pack.json --sync</code>, and manage mounted volumes with <code>mcpfs status</code>, <code>mcpfs refresh</code>, and <code>mcpfs unmount</code>.</p>
  </section>
</main>
<footer>
  <p>made with &lt;3 by <a href="${AUTHOR_URL}">@leostera</a> at <a href="${ORG_URL}">@cloudflare</a></p>
  <p class="links"><a href="${REPO_URL}">GitHub</a> · <a href="${NPM_URL}">npm</a> · <a href="/llms.txt">llms.txt</a> · <a href="/install.sh">install.sh</a></p>
</footer>
</div>
</body>
</html>`;
}
