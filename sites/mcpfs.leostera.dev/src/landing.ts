/**
 * The mcpfs landing page: warm paper, restrained layout, zero internal jargon, focused on what
 * developers and coding agents get.
 */
import { comparisonTable, renderFileExplorer, renderFolders, renderRuntimes, renderSafetyList } from './comparison.ts';
import { esc } from './html.ts';
import { AUTHOR_URL, NPM_PACKAGE, NPM_URL, onboardPrompt, ORG_URL, ORIGIN, REPO_URL } from './onboarding.ts';
import { paint, SESSIONS } from './sessions.ts';

const AGENTS = ['pi', 'claude', 'codex', 'opencode'] as const;

export const SETUP_COMMAND = `npx ${NPM_PACKAGE} setup`;

export const QUICKSTART_COMMANDS = [
  SETUP_COMMAND,
  'mcpfs add linear https://mcp.linear.app/mcp',
] as const;

export const QUICKSTART_TS = `import linear from "/Volumes/mcpfs/servers/linear/index.ts";

const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);
return open;`;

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
<meta property="og:title" content="mcpfs: cloudflare-native mcpfs for all your agents">
<meta property="og:description" content="Use mcpfs-cli to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.">
<meta property="og:url" content="${ORIGIN}">
<link rel="icon" type="image/svg+xml" href="/mcpfs.svg">
<link rel="stylesheet" href="/site.css">
<script src="/site.js" defer></script>
<title>mcpfs: cloudflare-native mcpfs for all your agents</title>
</head>
<body>
<a class="github-link" href="${REPO_URL}" aria-label="mcpfs on GitHub" title="mcpfs on GitHub"><img src="/github.svg" width="24" height="24" alt=""></a>
<div class="page">
<header class="hero">
  <img class="mark" src="/mcpfs.svg" width="84" height="84" alt="">
  <h1 id="title">mcpfs</h1>
  <p class="tagline">cloudflare-native mcpfs for all your agents</p>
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
    <h2 id="quickstart">One command, then connect your apps</h2>
    <p>Sign in with your email, auto-install the agent skill, mount <code>/Volumes/mcpfs/</code>, and open <code>https://&lt;username&gt;.mcpfs.xyz/apps</code> to connect apps in one click — or run <code>mcpfs add</code>:</p>
    <pre class="code"><code>${renderQuickstartCommands()}</code></pre>
    <p>Then any coding agent executes typed modules straight from <code>/Volumes/mcpfs/servers/</code> via <code>codemode</code>:</p>
    <pre class="code"><code>${renderQuickstartTs()}</code></pre>
  </section>
  <section class="section shots" aria-labelledby="walkthrough">
    <h2 id="walkthrough">How it works</h2>
    <p>Connect an MCP server once, use it from local agents as TypeScript files or from hosted agents over one personal MCP URL.</p>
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
${renderFileExplorer()}
${renderFolders()}
  </section>
  <section class="section" aria-labelledby="runtimes">
    <h2 id="runtimes">Works with every agent runtime</h2>
    <p>Use mounted TypeScript files locally and one personal MCP URL everywhere else.</p>
${renderRuntimes()}
  </section>
  <section class="section" aria-labelledby="safety">
    <h2 id="safety">Your tools on disk, your secrets in the cloud</h2>
    <p>Your agents get full TypeScript autocomplete and Git history without ever handling a credential.</p>
${renderSafetyList()}
  </section>
  <section class="section" aria-labelledby="compare">
    <h2 id="compare">Local files, hosted MCP, one account</h2>
    <p>Every connected app stays in sync across <code>/Volumes/mcpfs/</code> and <code>https://&lt;username&gt;.mcpfs.xyz/mcp</code>.</p>
${comparisonTable()}
  </section>
</main>
<footer>
  <p>made with &lt;3 by <a href="${AUTHOR_URL}">@leostera</a> at <a href="${ORG_URL}">@cloudflare</a></p>
  <p class="links"><a href="${REPO_URL}">GitHub</a><a href="${NPM_URL}">npm</a><a href="/setup.md">setup.md</a><a href="/llms.txt">llms.txt</a><a href="/install.sh">install.sh</a></p>
</footer>
</div>
</body>
</html>`;
}
