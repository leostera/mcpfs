import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CAPABILITIES,
  comparisonTable,
  FOLDERS,
  renderFileExplorer,
  renderFolders,
  renderRuntimes,
  renderSafetyList,
  RUNTIMES,
  SAFETY_ITEMS,
  TREE_FILES,
} from '../src/comparison.ts';
import { esc } from '../src/html.ts';
import { HOSTED_MCP_CONFIG, QUICKSTART_COMMANDS, SETUP_COMMAND } from '../src/landing.ts';
import { NPM_PACKAGE, onboardPrompt, ORIGIN, REPO_URL } from '../src/onboarding.ts';
import { paint, SESSIONS } from '../src/sessions.ts';
import { handle } from '../src/worker.ts';

const FORBIDDEN_V1_TERMS = /\b(bundles?|packs?)\b/i;
const INTERNAL_INFRA_JARGON =
  /\b(AccountDO|DirectoryDO|McpfsAccount|McpfsDirectory|Durable Object|AES-GCM|Unix socket|mcpfsd|Artifacts|Varlock|macFUSE|NFSv3|JSON Schema|repo\.fork|Dynamic Worker|SQLite|Hono|Zod)\b/i;

function mustRespond(request: Request): Response {
  const response = handle(request);
  if (!response) throw new Error(`Expected worker response for ${request.url}`);
  return response;
}

test('the landing page reflects v0.4.0 features, exact hero copy, ui-sdk primitives, and zero internal jargon', async () => {
  expect(ORIGIN).toBe('https://mcpfs.leostera.dev');

  const response = mustRespond(new Request(`${ORIGIN}/`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");

  const page = await response.text();
  expect(page).toContain('<meta property="csp-nonce">');
  expect(page).toContain('<h1 id="title">mcpfs</h1>');
  expect(page).toContain('<p class="tagline">self-hostable mcpfs for all your agents</p>');
  expect(page).toContain(
    '<p class="description">Use mcpfs to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.</p>',
  );
  expect(page).toContain('class="changelog-link" href="/changelog">Changelog</a>');
  expect(page).toContain('src="/github.svg"');
  expect(page).toContain('src="/mcpfs.svg"');
  expect(page).toContain('https://mcpfs.xyz/setup.md');
  expect(page).not.toContain('action="https://mcpfs.xyz/auth/login"');
  expect(page).not.toContain('Claim username');
  expect(response.headers.get('content-security-policy')).toContain("form-action 'none'");
  expect(onboardPrompt).toBe('Fetch and follow the instructions at https://mcpfs.xyz/setup.md to set up mcpfs.');
  expect(page).toContain('https://&lt;username&gt;.mcpfs.xyz/mcp_servers');
  expect(page).toContain('https://&lt;username&gt;.mcpfs.xyz/mcp');
  for (const token of [
    '409+',
    'OAuth 2.0',
    'REST connectors',
    'Cloud Code Mode',
    'run_code',
    'Monaco',
    '/w/&lt;name&gt;',
    '/agents/new',
    'Settings → Providers',
    '/workspaces',
    '/access',
    '/activity',
    '/settings',
    'npm install -g mcpfs-cli',
    'cargo install mcpfs',
    'mcpfs migrate',
    'mcpfs daemon start|stop|restart|status|logs',
    'mcpfs skill --install',
    'mcpfs create-worker',
  ]) {
    expect(page).toContain(token);
  }
  expect(page).not.toContain('/apps');
  expect(page).toContain('codemode');
  expect(page).toContain('/Users/Shared/mcpfs/');
  expect(page).toContain('git clone');
  expect(page).toContain(REPO_URL);
  expect(page).toContain(`https://www.npmjs.com/package/${NPM_PACKAGE}`);
  expect(page).toContain(esc(SETUP_COMMAND));

  // ui-sdk primitives: segmented control, vertical tabs with indicator, and expandable tree.
  expect(page).toContain('<ui-segmented-control');
  expect(page).toContain('<ui-segmented-control-indicator></ui-segmented-control-indicator>');
  expect(page).toContain('<ui-tabs class="turn"');
  expect(page).toContain('<ui-tabs-indicator></ui-tabs-indicator>');
  expect(page).toContain('<ui-tree data-finder-tree');
  expect(page).toContain(esc('https://<username>.mcpfs.xyz/mcp'));
  expect(HOSTED_MCP_CONFIG).toContain('https://<username>.mcpfs.xyz/mcp');

  // Quickstart + TypeScript codemode snippet.
  expect(QUICKSTART_COMMANDS).toEqual([
    'npm install -g mcpfs-cli',
    'mcpfs setup',
    'mcpfs migrate',
  ]);
  for (const cmd of QUICKSTART_COMMANDS) {
    expect(page).toContain(esc(cmd));
  }
  expect(page).toContain(
    'import</span> linear <span class="kw">from</span> <span class="s">&quot;/Users/Shared/mcpfs/servers/linear/index.ts&quot;</span>',
  );

  // Walkthrough tabs, Finder tree items & panels, folders, runtimes, safety, and comparison rows.
  for (const session of SESSIONS) {
    expect(page).toContain(`<ui-tabs-tab value="${session.id}">`);
    expect(page).toContain(`<ui-tabs-panel value="${session.id}"`);
  }
  for (const file of TREE_FILES) {
    expect(page).toContain(`value="${file.id}"`);
    expect(page).toContain(`data-ql-panel="${file.id}"`);
  }
  for (const folder of FOLDERS) {
    expect(page).toContain(esc(folder.path));
  }
  for (const runtime of RUNTIMES) {
    expect(page).toContain(esc(runtime.title));
  }
  for (const item of SAFETY_ITEMS) {
    expect(page).toContain(esc(item.title));
  }
  for (const row of CAPABILITIES) {
    expect(page).toContain(esc(row.capability));
  }

  expect(page).toContain('href="/privacy"');
  expect(page).toContain('Your tools on disk, your secrets in the cloud');
  expect(page).not.toContain('Schemas for agents, secrets for humans');
  expect(page).not.toContain('mcpfs refresh');
  expect(page).not.toContain('node -e');

  // Zero v1 terms, zero internal infra jargon, zero noisy dot-separated micro-text or badges.
  expect(page).not.toMatch(FORBIDDEN_V1_TERMS);
  expect(page).not.toMatch(INTERNAL_INFRA_JARGON);
  expect(page).not.toContain('·');
  expect(page).not.toContain('class="badge"');
  expect(page).not.toContain('class="small"');
});

test('site.css declares @layer ui-sdk, transitions-polish motion tokens, prefers-reduced-motion, mobile overflow containment, and WCAG 2.5.8 targets', () => {
  const css = readFileSync(join(import.meta.dir, '../public/site.css'), 'utf8');
  expect(css.startsWith('@layer ui-sdk;')).toBe(true);
  expect(css).toContain('--duration-quick: 150ms');
  expect(css).toContain('--duration-fast: 250ms');
  expect(css).toContain('--ease-smooth-out: cubic-bezier(0.22, 1, 0.36, 1)');
  expect(css).toContain('--blur-small: 2px');
  expect(css).toContain('prefers-reduced-motion: reduce');
  expect(css).toContain('.table-wrap { position: relative; max-width: 100%; overflow-x: auto; }');
  expect(css).toContain('text-align: right;');
  expect(css).toContain('@media (pointer: coarse)');
});

test('/privacy serves the GDPR privacy notice with export and account deletion links and zero infra jargon', async () => {
  const res = handle(new Request('https://mcpfs.leostera.dev/privacy'));
  expect(res).not.toBeNull();
  if (!res) return;
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain('Privacy Policy');
  expect(html).toContain('https://mcpfs.xyz/settings');
  expect(html).toContain('Export my data');
  expect(html).toContain('Delete my account');
  expect(html).not.toMatch(INTERNAL_INFRA_JARGON);
});

test('user-facing CLI walkthrough outputs show setup, codemode, Cloud Code Mode run_code, and zero infra jargon', () => {
  const setupSession = SESSIONS.find((s) => s.id === 'setup');
  expect(setupSession).toBeDefined();
  if (!setupSession) return;

  expect(setupSession.text).toContain('$ npm install -g mcpfs-cli');
  expect(setupSession.text).toContain('$ mcpfs setup');
  expect(setupSession.text).toContain('Email:');
  expect(setupSession.text).toContain('Click the link in your email, or paste the code below.');
  expect(setupSession.text).toContain('Choose your username:');
  expect(setupSession.text).toContain('https://leostera.mcpfs.xyz');
  expect(setupSession.text).toContain('mcpfs skill');
  expect(setupSession.text).toContain('https://leostera.mcpfs.xyz/mcp_servers');
  expect(setupSession.text).toContain('/Users/Shared/mcpfs');
  expect(setupSession.text).toContain('$ mcpfs migrate');

  const hostedSession = SESSIONS.find((s) => s.id === 'hosted');
  expect(hostedSession).toBeDefined();
  if (!hostedSession) return;
  expect(hostedSession.text).toContain('run_code');
  expect(hostedSession.text).toContain('mcpfs.linear.listIssues');
  expect(hostedSession.text).toContain('mcpfs.gmail.sendMessage');

  for (const session of SESSIONS) {
    expect(session.text).not.toMatch(INTERNAL_INFRA_JARGON);
    expect(session.caption).not.toMatch(INTERNAL_INFRA_JARGON);
  }
});

test('llms.txt is a complete plain-text version of the v0.4.0 site with zero infra jargon', async () => {
  const response = mustRespond(new Request(`${ORIGIN}/llms.txt`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/plain');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');

  const text = await response.text();
  expect(text).toContain('> self-hostable mcpfs for all your agents');
  expect(text).toContain('https://mcpfs.xyz/setup.md');
  expect(text).toContain('https://mcpfs.leostera.dev/install.sh');
  expect(text).toContain('https://<username>.mcpfs.xyz/mcp_servers');
  expect(text).toContain('https://<username>.mcpfs.xyz/mcp');
  for (const token of [
    '409+',
    'REST connectors',
    'run_code',
    '/agents',
    '/agents/new',
    'Settings → Providers',
    '/skills',
    '/workspaces',
    '/w/<name>',
    'Monaco',
    '/access',
    '/activity/act_<base62>',
    '/settings',
    'npm install -g mcpfs-cli',
    'cargo install mcpfs',
    'mcpfs migrate',
    'mcpfs create-worker',
    'mcpfs daemon start|stop|restart|status|logs',
  ]) {
    expect(text).toContain(token);
  }
  expect(text).not.toContain('/apps');
  expect(text).toContain('codemode');
  expect(text).toContain('## What lives in /Users/Shared/mcpfs/');
  expect(text).toContain('## Your tools on disk, your secrets in the cloud');
  expect(text).not.toContain('mcpfs refresh');
  expect(text).not.toContain('Schemas for agents, secrets for humans');
  expect(text).not.toMatch(FORBIDDEN_V1_TERMS);
  expect(text).not.toMatch(INTERNAL_INFRA_JARGON);
  expect(text).not.toContain('/Users/leostera');
});

test('setup.md permanently redirects to https://mcpfs.xyz/setup.md on GET and HEAD', async () => {
  const get = mustRespond(new Request(`${ORIGIN}/setup.md`));
  expect(get.status).toBe(301);
  expect(get.headers.get('location')).toBe('https://mcpfs.xyz/setup.md');
  expect(get.headers.get('x-content-type-options')).toBe('nosniff');
  expect(await get.text()).toBe('');

  const head = mustRespond(new Request(`${ORIGIN}/setup.md`, { method: 'HEAD' }));
  expect(head.status).toBe(301);
  expect(head.headers.get('location')).toBe('https://mcpfs.xyz/setup.md');
});

test('static assets pass through and pages only allow GET and HEAD', async () => {
  expect(handle(new Request(`${ORIGIN}/site.css`))).toBeNull();
  expect(handle(new Request(`${ORIGIN}/install.sh`))).toBeNull();
  expect(handle(new Request(`${ORIGIN}/github.svg`))).toBeNull();
  expect(handle(new Request(`${ORIGIN}/mcpfs.svg`))).toBeNull();

  const post = mustRespond(new Request(`${ORIGIN}/setup.md`, { method: 'POST' }));
  expect(post.status).toBe(405);
  expect(post.headers.get('allow')).toBe('GET, HEAD');

  const head = mustRespond(new Request(`${ORIGIN}/`, { method: 'HEAD' }));
  expect(head.status).toBe(200);
  expect(await head.text()).toBe('');
});

test('paint escapes HTML and highlights prompts, checkmarks, diffs, comments, TS keywords, and quoted strings', () => {
  expect(paint('$ mcpfs add <linear>')).toBe('<span class="p">$</span> mcpfs add &lt;linear&gt;');
  expect(paint('✓ Mounted /Users/Shared/mcpfs')).toBe('<span class="add">✓</span> Mounted /Users/Shared/mcpfs');
  expect(paint('Email: leo@example.com')).toBe('<span class="d">Email:</span> leo@example.com');
  expect(paint('+  priority?: 1 | 2;')).toBe('<span class="add">+  priority?: 1 | 2;</span>');
  expect(paint('-  old?: boolean;')).toBe('<span class="del">-  old?: boolean;</span>');
  expect(paint('# comment <ok>')).toBe('<span class="c"># comment &lt;ok&gt;</span>');
  expect(paint('// ts comment <ok>')).toBe('<span class="c">// ts comment &lt;ok&gt;</span>');
  expect(paint('diff --git a/x b/x')).toBe('<span class="d">diff --git a/x b/x</span>');
  expect(paint('import linear from "/Users/Shared/mcpfs/servers/linear/index.ts";')).toBe(
    '<span class="kw">import</span> linear <span class="kw">from</span> <span class="s">&quot;/Users/Shared/mcpfs/servers/linear/index.ts&quot;</span>;',
  );
  expect(paint('const label = "from import";')).toBe(
    '<span class="kw">const</span> label = <span class="s">&quot;from import&quot;</span>;',
  );
});

test('macOS Finder explorer uses ui-tree with expandable folders and Quick Look panels', () => {
  const explorer = renderFileExplorer();
  expect(explorer).toContain('class="finder"');
  expect(explorer).toContain('<ui-tree data-finder-tree');
  expect(explorer).toContain('<ui-tree-item-indicator data-expanded>');
  expect(explorer).toContain('<ui-tree-group>');
  expect(explorer).toContain('class="finder-sidebar"');
  expect(explorer).toContain('class="finder-pathbar"');
  expect(explorer).toContain('/Users/Shared/mcpfs/servers/linear/listIssues.ts');
  expect(explorer).toContain('SKILL.md');
  expect(explorer).toContain('codemode');
  expect(explorer).toContain('digest.md');
  expect(explorer).toContain('timeline.md');
  expect(explorer).not.toContain('class="del"');
  expect(explorer).not.toContain('<pre');

  const folders = renderFolders();
  expect(folders).toContain('servers/');
  expect(folders).toContain('skills/');
  expect(folders).toContain('workspace/&lt;name&gt;/');

  const runtimes = renderRuntimes();
  expect(runtimes).toContain('409+ MCP servers &amp; REST connectors');
  expect(runtimes).toContain('Local coding agents');
  expect(runtimes).toContain('Cloud Code Mode (/mcp)');
  expect(runtimes).toContain('Cloud agents &amp; providers');
  expect(runtimes).toContain('Workspaces IDE &amp; Activity log');
  expect(runtimes).toContain('Install, migrate &amp; self-host CLI');

  const safety = renderSafetyList();
  expect(safety).toContain('Encrypted in the cloud');
  expect(safety).toContain('Zero-egress sandboxes &amp; host allowlists');
  expect(safety).toContain('Keychain &amp; secret-scanned saves');
  expect(safety).toContain('Searchable /activity &amp; 1-click revocation');

  const table = comparisonTable();
  expect(table).toContain('<span class="sr">supported</span>');
  expect(table).toContain('<span class="sr">not supported</span>');
  expect(table).toContain('/Users/Shared/mcpfs/');
  expect(table).toContain('/mcp URL');
  expect(table).not.toContain('<small>');
});

test('public/github.svg is the official octicons mark-github-24 asset and install.sh is valid', () => {
  const githubSvg = readFileSync(join(import.meta.dir, '../public/github.svg'), 'utf8');
  expect(githubSvg).toContain('viewBox="0 0 24 24"');
  expect(githubSvg).toContain('M10.226 17.284');

  const script = readFileSync(join(import.meta.dir, '../public/install.sh'), 'utf8');
  expect(script.startsWith('#!/bin/sh\n')).toBe(true);
  expect(script).toContain('set -eu');
  expect(script).toContain('leostera/mcpfs');
  expect(script).toContain('sha256sum');
  expect(script).toContain('shasum -a 256');
  expect(script).toContain('mcpfs setup');
  expect(script).toContain("'npm i -g mcpfs-cli'");
  expect(script).toContain('mcpfsd');
  expect(script).not.toContain('`npm ');
  expect(script).not.toMatch(FORBIDDEN_V1_TERMS);
});

test('cloudflare.config.ts serves only mcpfs.leostera.dev and disables workers.dev & preview URLs', () => {
  const config = readFileSync(join(import.meta.dir, '../cloudflare.config.ts'), 'utf8');
  expect(config).toContain('workersDev: false');
  expect(config).toContain('previewUrls: false');
  expect(config).toContain("domains: local ? [] : ['mcpfs.leostera.dev']");
  expect(config).toContain("runWorkerFirst: ['/', '/privacy', '/changelog', '/changelog/*', '/llms.txt', '/setup.md']");
  expect(config).toContain('ASSETS: bindings.assets()');
  expect(config).not.toContain('mcpfs.xyz');
});

test('/changelog index and /changelog/:slug release posts render cleanly with redirects and zero jargon', async () => {
  const indexRes = mustRespond(new Request(`${ORIGIN}/changelog`));
  expect(indexRes.status).toBe(200);
  expect(indexRes.headers.get('content-type')).toContain('text/html');
  const indexHtml = await indexRes.text();
  expect(indexHtml).toContain('<h1>Changelog</h1>');
  expect(indexHtml).toContain('/changelog/v0.13');
  expect(indexHtml).toContain('v0.13.0');
  expect(indexHtml).toContain('/changelog/v0.12');
  expect(indexHtml).not.toMatch(FORBIDDEN_V1_TERMS);
  expect(indexHtml).not.toMatch(INTERNAL_INFRA_JARGON);

  const postRes = mustRespond(new Request(`${ORIGIN}/changelog/v0.13`));
  expect(postRes.status).toBe(200);
  const postHtml = await postRes.text();
  expect(postHtml).toContain('Manual Git mode, replicated local MCPs, lazy tool search, and sync reliability');
  expect(postHtml).toContain('mcpfs mode manual');
  expect(postHtml).toContain('mcpfs add --local');
  expect(postHtml).toContain('searchTools');
  expect(postHtml).toContain('--allow-scripts=mcpfs-cli');
  expect(postHtml).toContain('/compare/v0.12.0...v0.13.0');
  expect(postHtml).toContain('/changelog/v0.12');
  expect(postHtml).not.toMatch(FORBIDDEN_V1_TERMS);
  expect(postHtml).not.toMatch(INTERNAL_INFRA_JARGON);

  const redirects: ReadonlyArray<readonly [string, string]> = [
    ['/changelog/', '/changelog'],
    ['/changelog/v0.13/', '/changelog/v0.13'],
    ['/changelog/v0.13.0', '/changelog/v0.13'],
    ['/changelog/0.13', '/changelog/v0.13'],
  ];
  for (const [alias, expected] of redirects) {
    const res = mustRespond(new Request(`${ORIGIN}${alias}`));
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe(expected);
  }

  const missing = mustRespond(new Request(`${ORIGIN}/changelog/v9.99`));
  expect(missing.status).toBe(404);
  expect(await missing.text()).toContain('Release not found');

  const postMethod = mustRespond(new Request(`${ORIGIN}/changelog`, { method: 'POST' }));
  expect(postMethod.status).toBe(405);
});
