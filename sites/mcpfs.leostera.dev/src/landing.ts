import { comparisonTable, renderFileExplorer, renderFolders, renderRuntimes, renderSafetyList } from './comparison.ts';
import { esc } from './html.ts';
import { APP_ORIGIN, AUTHOR_URL, NPM_PACKAGE, NPM_URL, onboardPrompt, ORG_URL, ORIGIN, REPO_URL, SETUP_GUIDE_URL } from './onboarding.ts';
import { paint, SESSIONS } from './sessions.ts';

const AGENTS = ['pi', 'claude', 'codex', 'opencode'] as const;

export const SETUP_COMMAND = `npm install -g ${NPM_PACKAGE} && mcpfs setup`;

export const QUICKSTART_COMMANDS = [
  `npm install -g ${NPM_PACKAGE}`,
  'mcpfs setup',
  'mcpfs migrate',
] as const;

export const QUICKSTART_TS = `import linear from "/Users/Shared/mcpfs/servers/linear/index.ts";

const open = (await linear.listIssues({ team: "ENG" }))
  .filter((i) => i.priority <= 2);
return open;`;

export const HOSTED_MCP_CONFIG = `{
  "mcpServers": {
    "mcpfs": {
      "url": "https://<username>.mcpfs.xyz/mcp"
    }
  }
}`;

const COPY_MORPH_ICONS =
  '<span class="copy-icons" aria-hidden="true">' +
  '<svg class="ico-copy" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2"/></svg>' +
  '<svg class="ico-check" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 8.4 6.5 11.7 12.8 4.8"/></svg>' +
  '</span>';

function renderCopyBlock(renderedHtml: string, rawText: string, label: string): string {
  return `<div class="code-box">
      <pre class="code"><code>${renderedHtml}</code></pre>
      <button type="button" class="code-copy" aria-label="${esc(label)}" title="${esc(label)}" data-copy="${esc(rawText)}">${COPY_MORPH_ICONS}</button>
    </div>`;
}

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
      `<ui-tabs-tab value="${session.id}"><button type="button"${index === 0 ? ' data-selected aria-selected="true"' : ''}><span class="n">${index + 1}</span><span><b>${esc(session.name)}</b> ${esc(session.caption)}</span></button></ui-tabs-tab>`,
  ).join('\n        ');

  const panels = SESSIONS.map(
    (session, index) =>
      `<ui-tabs-panel value="${session.id}"${index === 0 ? '' : ' hidden'}>
        <figure class="panel ${session.look}">
          <div class="chrome" aria-hidden="true"><i></i><i></i><i></i><span>${esc(session.title)}</span></div>
          <pre>${paint(session.text)}</pre>
        </figure>
      </ui-tabs-panel>`,
  ).join('\n      ');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#faf8f4" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#111413" media="(prefers-color-scheme: dark)">
<meta property="csp-nonce">
<meta name="description" content="Use mcpfs to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.">
<meta property="og:title" content="mcpfs: self-hostable mcpfs for all your agents">
<meta property="og:description" content="Use mcpfs to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.">
<meta property="og:url" content="${ORIGIN}">
<link rel="icon" type="image/svg+xml" href="/mcpfs.svg">
<link rel="stylesheet" href="/site.css">
<script type="module" src="/site.js"></script>
<title>mcpfs: self-hostable mcpfs for all your agents</title>
</head>
<body>
<a class="github-link" href="${REPO_URL}" aria-label="mcpfs on GitHub" title="mcpfs on GitHub"><img src="/github.svg" width="24" height="24" alt=""></a>
<div class="page">
<header class="hero">
  <img class="mark" src="/mcpfs.svg" width="84" height="84" alt="">
  <h1 id="title">mcpfs</h1>
  <p class="tagline">self-hostable mcpfs for all your agents</p>
  <p class="description">Use mcpfs to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.</p>
  <form class="claim-form" action="${APP_ORIGIN}/auth/login" method="GET">
    <label class="claim-field" for="claim-username">
      <span class="sr-only">Claim your username</span>
      <input id="claim-username" name="username" type="text" required minlength="3" maxlength="32" pattern="[a-z0-9][a-z0-9-]{1,30}[a-z0-9]" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="your-name">
      <span class="claim-suffix" aria-hidden="true">.mcpfs.xyz</span>
    </label>
    <button class="claim-submit" type="submit">Claim username</button>
  </form>
  <div class="onboard-action">
    <button class="onboard" type="button" data-copy="${esc(onboardPrompt)}" data-toast="Setup prompt copied">
      <span>Onboard your agent</span><span class="marks">${marks}</span>
    </button>
    <p class="copy-toast" role="status" hidden></p>
  </div>
  <p class="install">
    or set it up yourself:
    <span class="install-action">
      <button type="button" class="install-command" title="Copy setup command" data-copy="${esc(SETUP_COMMAND)}" data-toast="Setup command copied"><code>${esc(SETUP_COMMAND)}</code>${COPY_MORPH_ICONS}</button>
      <span class="copy-toast" role="status" hidden></span>
    </span>
  </p>
</header>
<main>
  <section class="section" aria-labelledby="quickstart">
    <div class="section-head">
      <h2 id="quickstart">One command, then connect your apps</h2>
      <ui-segmented-control data-runtime-switch aria-label="Agent runtime" default-value="local">
        <ui-segmented-control-indicator></ui-segmented-control-indicator>
        <ui-segmented-control-item value="local" data-checked>Local agents</ui-segmented-control-item>
        <ui-segmented-control-item value="hosted">Hosted agents</ui-segmented-control-item>
      </ui-segmented-control>
    </div>
    <div class="runtime-panel" data-runtime-panel="local">
      <p>Install <code>mcpfs</code> globally (<code>npm install -g mcpfs-cli</code> or <code>cargo install mcpfs</code>) so it stays on your <code>$PATH</code>. Then run <code>mcpfs setup</code> to sign in by email, install the agent skill, mount <code>/Users/Shared/mcpfs/</code>, auto-detect existing <code>mcp.json</code> configs to migrate, and open <code>https://&lt;username&gt;.mcpfs.xyz/mcp_servers</code> to connect any of 409+ verified MCP servers or OAuth 2.0 &amp; API-key REST connectors:</p>
      ${renderCopyBlock(renderQuickstartCommands(), QUICKSTART_COMMANDS.join('\n'), 'Copy setup commands')}
      <p>Then any coding agent executes typed modules straight from <code>/Users/Shared/mcpfs/servers/</code> via <code>codemode</code>:</p>
      ${renderCopyBlock(renderQuickstartTs(), QUICKSTART_TS, 'Copy TypeScript example')}
    </div>
    <div class="runtime-panel" data-runtime-panel="hosted" hidden>
      <p>For hosted or mobile agents without a local filesystem (Cloudflare Managed Agents, Claude Managed Agents, Grokbot, Claude Desktop/iOS, ChatGPT), plug in one personal MCP URL (with OAuth 2.1):</p>
      ${renderCopyBlock(paint(HOSTED_MCP_CONFIG), HOSTED_MCP_CONFIG, 'Copy hosted MCP config')}
      <p>Exposes <code>search_tools</code>, <code>describe_tool</code>, <code>call_tool</code>, and <strong>Cloud Code Mode</strong> (<code>run_code</code> — running multi-tool JS scripts via <code>mcpfs.&lt;server&gt;.&lt;tool&gt;(args)</code> in an isolated zero-egress sandbox), plus server management, workspaces, and <code>audit_log</code>.</p>
    </div>
  </section>
  <section class="section shots" aria-labelledby="walkthrough">
    <h2 id="walkthrough">How it works</h2>
    <p>Connect an MCP server or REST API once, run it locally as TypeScript files via <code>codemode</code> or remotely via Cloud Code Mode (<code>run_code</code>) over one personal MCP URL.</p>
    <ui-tabs class="turn" data-walkthrough-tabs default-value="setup" orientation="vertical">
      <ui-tabs-list class="steps" aria-label="Walkthrough steps">
        <ui-tabs-indicator></ui-tabs-indicator>
        ${tabs}
      </ui-tabs-list>
      <div class="screen">
      ${panels}
      </div>
    </ui-tabs>
  </section>
  <section class="section" aria-labelledby="layout">
    <h2 id="layout">What lives in /Users/Shared/mcpfs/</h2>
    <p>One mounted folder on macOS — plain <code>git clone</code> on Linux and CI — plus an embedded Monaco code editor at <code>/w/&lt;name&gt;</code> in the web app.</p>
${renderFileExplorer()}
${renderFolders()}
  </section>
  <section class="section" aria-labelledby="runtimes">
    <h2 id="runtimes">Works with every agent runtime</h2>
    <p>409+ verified MCP servers, OAuth 2.0 &amp; API-key REST connectors, Cloud Code Mode, cloud agents, and an embedded workspace IDE.</p>
${renderRuntimes()}
  </section>
  <section class="section" aria-labelledby="safety">
    <h2 id="safety">Your tools on disk, your secrets in the cloud</h2>
    <p>Your agents get full TypeScript autocomplete, isolated code sandboxes, and Git history without ever handling a credential.</p>
${renderSafetyList()}
  </section>
  <section class="section" aria-labelledby="compare">
    <h2 id="compare">Local files, hosted MCP, one account</h2>
    <p>Every connected MCP server and REST connector stays in sync across <code>/Users/Shared/mcpfs/</code> and <code>https://&lt;username&gt;.mcpfs.xyz/mcp</code>.</p>
${comparisonTable()}
  </section>
</main>
<footer>
  <p>made with &lt;3 by <a href="${AUTHOR_URL}">@leostera</a> at <a href="${ORG_URL}">@cloudflare</a></p>
  <p class="links"><a href="${REPO_URL}">GitHub</a><a href="${NPM_URL}">npm</a><a href="${SETUP_GUIDE_URL}">setup.md</a><a href="/llms.txt">llms.txt</a><a href="/install.sh">install.sh</a><a href="/privacy">Privacy</a></p>
</footer>
</div>
</body>
</html>`;
}
