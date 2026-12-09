/**
 * The mcpfs v2 landing page: Anthropic's "Code execution with MCP" filesystem as a service on
 * Cloudflare Artifacts — one mounted volume at /Volumes/mcpfs/ on macOS or git clone in any
 * Cloudflare Sandbox / CI.
 */
import { comparisonTable, renderFolders, renderSafetyGrid, renderTree } from './comparison.ts';
import { esc } from './html.ts';
import { AUTHOR_URL, NPM_PACKAGE, NPM_URL, onboardPrompt, ORG_URL, ORIGIN, REPO_URL } from './onboarding.ts';
import { paint, SESSIONS } from './sessions.ts';

const AGENTS = ['pi', 'claude', 'codex', 'opencode'] as const;

export const INSTALLS = [
  { id: 'npx', label: 'npx', cmd: `npx ${NPM_PACKAGE} setup` },
  { id: 'npm', label: 'npm', cmd: `npm i -g ${NPM_PACKAGE}` },
  { id: 'pnpm', label: 'pnpm', cmd: `pnpm add -g ${NPM_PACKAGE}` },
  { id: 'curl', label: 'curl', cmd: `curl -fsSL ${ORIGIN}/install.sh | sh` },
] as const;

export const QUICKSTART_COMMANDS = [
  'npx mcpfs-cli setup',
  'mcpfs add linear https://mcp.linear.app/mcp',
] as const;

export const QUICKSTART_TS = `import linear from "/Volumes/mcpfs/servers/linear";
const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);`;

function renderQuickstartCommands(): string {
  return QUICKSTART_COMMANDS.map((cmd) => `<span class="p">$</span> ${esc(cmd)}`).join('\n');
}

function renderQuickstartTs(): string {
  return paint(QUICKSTART_TS);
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
<meta name="description" content="Anthropic's Code execution with MCP filesystem — as a service on Cloudflare Artifacts. One mounted volume at /Volumes/mcpfs/ on macOS or git clone in any Cloudflare Sandbox / CI.">
<meta property="og:title" content="mcpfs: Code execution with MCP on Cloudflare Artifacts">
<meta property="og:description" content="One mounted volume at /Volumes/mcpfs/ on macOS (or git clone in any Cloudflare Sandbox / CI). Typed TypeScript modules for MCP servers, synced skills, repo-per-folder workspaces, and Varlock-grade secret safety.">
<meta property="og:url" content="${ORIGIN}">
<link rel="icon" type="image/svg+xml" href="/mcpfs.svg">
<link rel="stylesheet" href="/site.css">
<script src="/site.js" defer></script>
<title>mcpfs: Code execution with MCP on Cloudflare Artifacts</title>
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
  <p class="tagline">Anthropic’s <em>“Code execution with MCP”</em> filesystem — as a service on Cloudflare Artifacts</p>
  <p class="description">One mounted volume at <code>/Volumes/mcpfs/</code> on macOS — or <code>git clone</code> in any Cloudflare Sandbox or CI. Coding agents import typed TypeScript modules from <code>servers/</code>, save reusable scripts in <code>skills/</code>, and spin up per-task Git workspaces under <code>workspace/</code> with zero secrets on disk or in Git.</p>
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
    <p class="small">Cloudflare Artifacts · /Volumes/mcpfs/ on macOS · git clone in Sandboxes &amp; CI · schemas for agents, secrets for humans</p>
  </div>
</header>
<main>
  <section class="section" aria-labelledby="quickstart">
    <h2 id="quickstart">Two commands, then just write TypeScript</h2>
    <p>Enter your email, click the sign-in link or paste the code, and claim your username at <code>${ORIGIN}/u/&lt;username&gt;</code>. Your volume mounts at <code>/Volumes/mcpfs/</code> automatically — then connect an MCP server:</p>
    <pre class="code"><code>${renderQuickstartCommands()}</code></pre>
    <p>Now any coding agent imports typed TypeScript modules straight from <code>/Volumes/mcpfs/servers/</code> — filtering and composing in code without stuffing raw tool schemas into context:</p>
    <pre class="code code-ts"><code>${renderQuickstartTs()}</code></pre>
  </section>
  <section class="section shots" aria-labelledby="walkthrough">
    <h2 id="walkthrough">How code-mode MCP works end to end</h2>
    <p>Sign in once by email, connect remote MCP servers, compile their JSON Schemas into Git-versioned TypeScript modules, and keep every credential off your machine.</p>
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
    <h2 id="layout">Three Artifacts-backed folders under /Volumes/mcpfs/</h2>
    <p>One mounted volume on macOS — backed by three distinct Cloudflare Artifacts repository semantics so schemas, skills, and task workspaces scale cleanly.</p>
${renderFolders()}
    <pre class="code"><code>${renderTree()}</code></pre>
    <p class="note">Every <code>mkdir</code> under <code>/Volumes/mcpfs/workspace/</code> provisions its own Cloudflare Artifacts repository — giving agents effectively infinite isolated storage with per-task Git history and instant <code>repo.fork()</code>.</p>
  </section>
  <section class="section" aria-labelledby="safety">
    <h2 id="safety">Schemas for agents, secrets for humans</h2>
    <p>Varlock-grade secret safety is built into every layer from macOS Keychain to Cloudflare’s <code>AccountDO</code> — so agents get full TypeScript ergonomics without ever seeing a token.</p>
${renderSafetyGrid()}
  </section>
  <section class="section" aria-labelledby="compare">
    <h2 id="compare">Mount on macOS or git clone in any sandbox</h2>
    <p>Use the native <code>/Volumes/mcpfs/</code> volume on macOS with <code>mcpfsd</code>, or run plain <code>git clone</code> in any Cloudflare Sandbox, Linux host, or CI job — backed by the exact same Artifacts repositories.</p>
${comparisonTable()}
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
