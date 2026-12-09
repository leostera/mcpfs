/**
 * The mcpfs landing page: warm paper, restrained layout, zero internal jargon, focused on what
 * developers and coding agents get.
 */
import { comparisonTable, renderFolders, renderSafetyList, renderTree } from './comparison.ts';
import { esc } from './html.ts';
import { AUTHOR_URL, NPM_PACKAGE, NPM_URL, onboardPrompt, ORG_URL, ORIGIN, REPO_URL } from './onboarding.ts';
import { paint, SESSIONS } from './sessions.ts';

const AGENTS = ['pi', 'claude', 'codex', 'opencode'] as const;

export const SETUP_COMMAND = `npx ${NPM_PACKAGE} setup`;

export const QUICKSTART_COMMANDS = [
  SETUP_COMMAND,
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
<meta name="description" content="Use mcpfs-cli to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.">
<meta property="og:title" content="mcpfs: self-hostable mcpfs for all your agents">
<meta property="og:description" content="Use mcpfs-cli to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.">
<meta property="og:url" content="${ORIGIN}">
<link rel="icon" type="image/svg+xml" href="/mcpfs.svg">
<link rel="stylesheet" href="/site.css">
<script src="/site.js" defer></script>
<title>mcpfs: self-hostable mcpfs for all your agents</title>
</head>
<body>
<a class="github-link" href="${REPO_URL}" aria-label="mcpfs on GitHub" title="mcpfs on GitHub">
  <svg width="24" height="24" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82A7.65 7.65 0 0 1 8 4.73c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
  </svg>
</a>
<div class="page">
<header class="hero">
  <img class="mark" src="/mcpfs.svg" width="84" height="84" alt="">
  <h1 id="title">mcpfs</h1>
  <p class="tagline">self-hostable mcpfs for all your agents</p>
  <p class="description">Use mcpfs-cli to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.</p>
  <div class="onboard-action">
    <button class="onboard" type="button" data-copy="${esc(onboardPrompt)}" data-toast="Setup prompt copied">
      <span>Onboard your agent</span><span class="marks">${marks}</span>
    </button>
    <p class="copy-toast" role="status" hidden></p>
  </div>
  <p class="install">
    or set it up yourself:
    <span class="install-action">
      <button type="button" class="install-command" title="Copy setup command" data-copy="${esc(SETUP_COMMAND)}" data-toast="Setup command copied"><code>${esc(SETUP_COMMAND)}</code></button>
      <span class="copy-toast" role="status" hidden></span>
    </span>
  </p>
</header>
<main>
  <section class="section" aria-labelledby="quickstart">
    <h2 id="quickstart">Two commands, then write TypeScript</h2>
    <p>Sign in with your email, claim your username at <code>${ORIGIN}/u/&lt;username&gt;</code>, and add an MCP server.</p>
    <pre class="code"><code>${renderQuickstartCommands()}</code></pre>
    <p>Then any coding agent imports typed modules straight from <code>/Volumes/mcpfs/servers/</code>:</p>
    <pre class="code"><code>${renderQuickstartTs()}</code></pre>
  </section>
  <section class="section shots" aria-labelledby="walkthrough">
    <h2 id="walkthrough">How it works</h2>
    <p>Connect an MCP server once, use it from any coding agent as plain files, and review every tool change like code.</p>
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
    <h2 id="layout">What lives in /Volumes/mcpfs/</h2>
    <p>One mounted folder on macOS — or plain <code>git clone</code> on Linux, CI, and sandboxes.</p>
    <pre class="code"><code>${renderTree()}</code></pre>
${renderFolders()}
  </section>
  <section class="section" aria-labelledby="safety">
    <h2 id="safety">Schemas for agents, secrets for humans</h2>
    <p>Your agents get full TypeScript autocomplete and Git history without ever handling a credential.</p>
${renderSafetyList()}
  </section>
  <section class="section" aria-labelledby="compare">
    <h2 id="compare">Mount on macOS or clone anywhere</h2>
    <p>Use the mounted volume locally, or run <code>git clone</code> in CI and sandboxes.</p>
${comparisonTable()}
  </section>
</main>
<footer>
  <p>made with &lt;3 by <a href="${AUTHOR_URL}">@leostera</a> at <a href="${ORG_URL}">@cloudflare</a></p>
  <p class="links"><a href="${REPO_URL}">GitHub</a><a href="${NPM_URL}">npm</a><a href="/llms.txt">llms.txt</a><a href="/install.sh">install.sh</a></p>
</footer>
</div>
</body>
</html>`;
}
