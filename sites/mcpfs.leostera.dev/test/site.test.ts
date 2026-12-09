import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CAPABILITIES,
  comparisonTable,
  FOLDERS,
  renderFileExplorer,
  renderFolders,
  renderSafetyList,
  SAFETY_ITEMS,
  TREE_FILES,
} from '../src/comparison.ts';
import { esc } from '../src/html.ts';
import { QUICKSTART_COMMANDS, SETUP_COMMAND } from '../src/landing.ts';
import { NPM_PACKAGE, onboardPrompt, ORIGIN, REPO_URL } from '../src/onboarding.ts';
import { paint, SESSIONS } from '../src/sessions.ts';
import { handle, isApiPath, route, type SiteEnv } from '../src/worker.ts';

const FORBIDDEN_V1_TERMS = /\b(bundles?|packs?)\b/i;
const INTERNAL_INFRA_JARGON =
  /\b(AccountDO|Durable Object|AES-GCM|Unix socket|mcpfsd|Keychain|Artifacts|Varlock|macFUSE|NFSv3|JSON Schema|repo\.fork)\b/i;

function mustRespond(request: Request): Response {
  const response = handle(request);
  if (!response) throw new Error(`Expected worker response for ${request.url}`);
  return response;
}

test('the landing page uses mcpfs.xyz, exact hero copy, official GitHub mark, /setup.md onboarding, and macOS Finder preview', async () => {
  expect(ORIGIN).toBe('https://mcpfs.xyz');

  const response = mustRespond(new Request(`${ORIGIN}/`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");

  const page = await response.text();
  expect(page).toContain('<h1 id="title">mcpfs</h1>');
  expect(page).toContain('<p class="tagline">cloudflare-native mcpfs for all your agents</p>');
  expect(page).toContain(
    '<p class="description">Use mcpfs-cli to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.</p>',
  );
  expect(page).toContain('src="/github.svg"');
  expect(page).not.toContain('<svg ');
  expect(page).toContain('src="/mcpfs.svg"');
  expect(page).toContain('https://mcpfs.xyz/setup.md');
  expect(onboardPrompt).toBe('Fetch and follow the instructions at https://mcpfs.xyz/setup.md to set up mcpfs.');
  expect(page).toContain('https://&lt;username&gt;.mcpfs.xyz');
  expect(page).toContain('/Volumes/mcpfs/');
  expect(page).toContain('git clone');
  expect(page).toContain(REPO_URL);
  expect(page).toContain(`https://www.npmjs.com/package/${NPM_PACKAGE}`);
  expect(page).toContain(SETUP_COMMAND);

  // 2-command zero-friction quickstart + TypeScript import snippet.
  expect(QUICKSTART_COMMANDS).toEqual([
    'npx mcpfs-cli setup',
    'mcpfs add linear https://mcp.linear.app/mcp',
  ]);
  for (const cmd of QUICKSTART_COMMANDS) {
    expect(page).toContain(esc(cmd));
  }
  expect(page).toContain(
    'import</span> linear <span class="kw">from</span> <span class="s">&quot;/Volumes/mcpfs/servers/linear&quot;</span>',
  );

  // Interactive walkthrough steps & Finder preview tabs.
  for (const session of SESSIONS) {
    expect(page).toContain(`id="tab-${session.id}"`);
    expect(page).toContain(`role="tabpanel" id="shot-${session.id}"`);
  }
  for (const file of TREE_FILES) {
    expect(page).toContain(`id="file-tab-${file.id}"`);
    expect(page).toContain(`id="file-panel-${file.id}"`);
  }
  for (const folder of FOLDERS) {
    expect(page).toContain(esc(folder.path));
  }
  for (const item of SAFETY_ITEMS) {
    expect(page).toContain(esc(item.title));
  }
  for (const row of CAPABILITIES) {
    expect(page).toContain(esc(row.capability));
  }

  expect(page).toContain('Schemas for agents, secrets for humans');

  // Zero v1 terms, zero internal infra jargon, zero noisy dot-separated micro-text or badges.
  expect(page).not.toMatch(FORBIDDEN_V1_TERMS);
  expect(page).not.toMatch(INTERNAL_INFRA_JARGON);
  expect(page).not.toContain('·');
  expect(page).not.toContain('class="badge"');
  expect(page).not.toContain('class="small"');
});

test('user-facing CLI walkthrough outputs show email -> code -> username.mcpfs.xyz -> mount with zero infra jargon', () => {
  const setupSession = SESSIONS.find((s) => s.id === 'setup');
  expect(setupSession).toBeDefined();
  if (!setupSession) return;

  expect(setupSession.text).toContain('$ npx mcpfs-cli setup');
  expect(setupSession.text).toContain('Email:');
  expect(setupSession.text).toContain('Click the link in your email, or paste the code below.');
  expect(setupSession.text).toContain('Choose your username:');
  expect(setupSession.text).toContain('https://leostera.mcpfs.xyz');
  expect(setupSession.text).toContain('/Volumes/mcpfs');
  expect(setupSession.text).toContain('$ mcpfs add linear https://mcp.linear.app/mcp');

  for (const session of SESSIONS) {
    expect(session.text).not.toMatch(INTERNAL_INFRA_JARGON);
    expect(session.caption).not.toMatch(INTERNAL_INFRA_JARGON);
  }
});

test('llms.txt is a complete plain-text version of the site pointing to mcpfs.xyz and /setup.md', async () => {
  const response = mustRespond(new Request(`${ORIGIN}/llms.txt`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/plain');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');

  const text = await response.text();
  expect(text).toContain('> cloudflare-native mcpfs for all your agents');
  expect(text).toContain('https://mcpfs.xyz/setup.md');
  expect(text).toContain('https://mcpfs.xyz/install.sh');
  expect(text).toContain('## What lives in /Volumes/mcpfs/');
  expect(text).toContain('## Schemas for agents, secrets for humans');
  expect(text).not.toMatch(FORBIDDEN_V1_TERMS);
  expect(text).not.toMatch(INTERNAL_INFRA_JARGON);
  expect(text).not.toContain('/Users/');
});

test('setup.md provides step-by-step agent onboarding instructions for mcpfs.xyz', async () => {
  const response = mustRespond(new Request(`${ORIGIN}/setup.md`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/markdown');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');

  const text = await response.text();
  expect(text).toContain('# Set up mcpfs');
  expect(text).toContain('npx mcpfs-cli setup');
  expect(text).toContain('mcpfs add linear https://mcp.linear.app/mcp');
  expect(text).toContain('https://<username>.mcpfs.xyz');
  expect(text).toContain('import linear from "/Volumes/mcpfs/servers/linear";');
  expect(text).toContain('https://mcpfs.xyz/install.sh');
  expect(text).not.toMatch(FORBIDDEN_V1_TERMS);
  expect(text).not.toMatch(INTERNAL_INFRA_JARGON);
  expect(text).not.toContain('/Users/');
});

test('worker proxies /api/* and /auth/* directly to env.API and serves static assets otherwise', async () => {
  expect(isApiPath('/api')).toBe(true);
  expect(isApiPath('/api/bootstrap')).toBe(true);
  expect(isApiPath('/auth')).toBe(true);
  expect(isApiPath('/auth/start')).toBe(true);
  expect(isApiPath('/apiv2')).toBe(false);
  expect(isApiPath('/authors')).toBe(false);
  expect(isApiPath('/')).toBe(false);

  const apiCalls: string[] = [];
  const assetCalls: string[] = [];
  const env: SiteEnv = {
    API: {
      fetch: async (req: Request) => {
        apiCalls.push(`${req.method} ${new URL(req.url).pathname}`);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    },
    ASSETS: {
      fetch: async (req: Request) => {
        assetCalls.push(new URL(req.url).pathname);
        return new Response('asset', { status: 200 });
      },
    },
  };

  const apiRes = await route(new Request(`${ORIGIN}/api/rpc`, { method: 'POST' }), env);
  expect(apiRes.status).toBe(200);
  const authRes = await route(new Request(`${ORIGIN}/auth/verify`, { method: 'POST' }), env);
  expect(authRes.status).toBe(200);
  const assetRes = await route(new Request(`${ORIGIN}/github.svg`), env);
  expect(assetRes.status).toBe(200);

  expect(apiCalls).toEqual(['POST /api/rpc', 'POST /auth/verify']);
  expect(assetCalls).toEqual(['/github.svg']);

  const post = mustRespond(new Request(`${ORIGIN}/setup.md`, { method: 'POST' }));
  expect(post.status).toBe(405);
  expect(post.headers.get('allow')).toBe('GET, HEAD');

  const head = mustRespond(new Request(`${ORIGIN}/`, { method: 'HEAD' }));
  expect(head.status).toBe(200);
  expect(await head.text()).toBe('');
});

test('paint escapes HTML and highlights prompts, checkmarks, diffs, comments, TS keywords, and quoted strings', () => {
  expect(paint('$ mcpfs add <linear>')).toBe('<span class="p">$</span> mcpfs add &lt;linear&gt;');
  expect(paint('✓ Mounted /Volumes/mcpfs')).toBe('<span class="add">✓</span> Mounted /Volumes/mcpfs');
  expect(paint('Email: leo@example.com')).toBe('<span class="d">Email:</span> leo@example.com');
  expect(paint('+  priority?: 1 | 2;')).toBe('<span class="add">+  priority?: 1 | 2;</span>');
  expect(paint('-  old?: boolean;')).toBe('<span class="del">-  old?: boolean;</span>');
  expect(paint('# comment <ok>')).toBe('<span class="c"># comment &lt;ok&gt;</span>');
  expect(paint('// ts comment <ok>')).toBe('<span class="c">// ts comment &lt;ok&gt;</span>');
  expect(paint('diff --git a/x b/x')).toBe('<span class="d">diff --git a/x b/x</span>');
  expect(paint('import linear from "/Volumes/mcpfs/servers/linear";')).toBe(
    '<span class="kw">import</span> linear <span class="kw">from</span> <span class="s">&quot;/Volumes/mcpfs/servers/linear&quot;</span>;',
  );
  expect(paint('const label = "from import";')).toBe(
    '<span class="kw">const</span> label = <span class="s">&quot;from import&quot;</span>;',
  );
});

test('macOS Finder explorer, folders, safety list, and comparison table render cleanly without double-spaced pre lines', () => {
  const explorer = renderFileExplorer();
  expect(explorer).toContain('class="finder"');
  expect(explorer).toContain('class="finder-sidebar"');
  expect(explorer).toContain('class="finder-pathbar"');
  expect(explorer).toContain('/Volumes/mcpfs/servers/linear/listIssues.ts');
  expect(explorer).toContain('SKILL.md');
  expect(explorer).toContain('digest.md');
  expect(explorer).toContain('timeline.md');
  expect(explorer).toContain('role="tablist"');
  expect(explorer).toContain('role="tabpanel"');
  expect(explorer).not.toContain('class="del"');
  // Must use div lines rather than newline-joined flex spans inside <pre>.
  expect(explorer).not.toContain('<pre');

  const folders = renderFolders();
  expect(folders).toContain('servers/');
  expect(folders).toContain('skills/');
  expect(folders).toContain('workspace/&lt;name&gt;/');

  const safety = renderSafetyList();
  expect(safety).toContain('Zero credentials on disk');
  expect(safety).toContain('Scrubbed responses');
  expect(safety).toContain('Pre-commit leak checks');

  const table = comparisonTable();
  expect(table).toContain('<span class="sr">supported</span>');
  expect(table).toContain('<span class="sr">not supported</span>');
  expect(table).toContain('/Volumes/mcpfs/');
  expect(table).toContain('git clone');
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

test('cloudflare.config.ts routes mcpfs.xyz + mcpfs.leostera.dev, binds API worker, and disables workers.dev', () => {
  const config = readFileSync(join(import.meta.dir, '../cloudflare.config.ts'), 'utf8');
  expect(config).toContain('workersDev: false');
  expect(config).toContain('previewUrls: false');
  expect(config).toContain("domains: local ? [] : ['mcpfs.xyz', 'mcpfs.leostera.dev']");
  expect(config).toContain("runWorkerFirst: ['/', '/llms.txt', '/setup.md', '/api/*', '/auth/*']");
  expect(config).toContain('ASSETS: bindings.assets()');
  expect(config).toContain("API: bindings.worker({ worker: 'mcpfs' })");
});
