import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CAPABILITIES,
  comparisonTable,
  FOLDERS,
  renderFolders,
  renderSafetyList,
  renderTree,
  SAFETY_ITEMS,
} from '../src/comparison.ts';
import { esc } from '../src/html.ts';
import { QUICKSTART_COMMANDS, SETUP_COMMAND } from '../src/landing.ts';
import { NPM_PACKAGE, ORIGIN, REPO_URL } from '../src/onboarding.ts';
import { paint, SESSIONS } from '../src/sessions.ts';
import { handle } from '../src/worker.ts';

const FORBIDDEN_V1_TERMS = /\b(bundles?|packs?)\b/i;
const INTERNAL_INFRA_JARGON =
  /\b(AccountDO|Durable Object|AES-GCM|Unix socket|mcpfsd|Keychain|Artifacts|Varlock|macFUSE|NFSv3|JSON Schema|repo\.fork)\b/i;

function mustRespond(request: Request): Response {
  const response = handle(request);
  if (!response) throw new Error(`Expected worker response for ${request.url}`);
  return response;
}

test('the landing page is restrained, user-value focused, and free of internal jargon or dot-separated clutter', async () => {
  const response = mustRespond(new Request(`${ORIGIN}/`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");

  const page = await response.text();
  expect(page).toContain('<h1 id="title">mcpfs</h1>');
  expect(page).toContain('<p class="tagline">self-hostable mcpfs for all your agents</p>');
  expect(page).toContain(
    '<p class="description">Use mcpfs-cli to give your agents mcpfs tools, skills, and workspaces versioned and synced across machines, and all your secrets safe on the cloud.</p>',
  );
  expect(page).toContain('src="/mcpfs.svg"');
  expect(page).toContain('/Volumes/mcpfs/');
  expect(page).toContain('git clone');
  expect(page).toContain(`${ORIGIN}/llms.txt`);
  expect(page).toContain(`${ORIGIN}/u/`);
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
  expect(page).toContain('linear.listIssues');
  expect(page).toContain('i.priority &lt;= 2');

  // Walkthrough steps, folders, safety points, and comparison rows.
  for (const session of SESSIONS) {
    expect(page).toContain(`id="tab-${session.id}"`);
    expect(page).toContain(`role="tabpanel" id="shot-${session.id}"`);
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

test('user-facing CLI walkthrough outputs show email -> code -> username -> mount with zero infra jargon', () => {
  const setupSession = SESSIONS.find((s) => s.id === 'setup');
  expect(setupSession).toBeDefined();
  if (!setupSession) return;

  expect(setupSession.text).toContain('$ npx mcpfs-cli setup');
  expect(setupSession.text).toContain('Email:');
  expect(setupSession.text).toContain('Click the link in your email, or paste the code below.');
  expect(setupSession.text).toContain('Choose your username:');
  expect(setupSession.text).toContain(`${ORIGIN}/u/leostera`);
  expect(setupSession.text).toContain('/Volumes/mcpfs');
  expect(setupSession.text).toContain('$ mcpfs add linear https://mcp.linear.app/mcp');

  for (const session of SESSIONS) {
    expect(session.text).not.toMatch(INTERNAL_INFRA_JARGON);
    expect(session.caption).not.toMatch(INTERNAL_INFRA_JARGON);
  }
});

test('llms.txt teaches agents the npx mcpfs-cli setup flow, /Volumes/mcpfs/ layout, and security guarantees', async () => {
  const response = mustRespond(new Request(`${ORIGIN}/llms.txt`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/plain');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');

  const text = await response.text();
  for (const section of [
    '## Quickstart',
    '## Inside /Volumes/mcpfs/',
    '## Sandboxes & CI',
    '## CLI commands',
    '## Security: schemas for agents, secrets for humans',
  ]) {
    expect(text).toContain(section);
  }

  expect(text).toContain('npx mcpfs-cli setup');
  expect(text).toContain('mcpfs add linear https://mcp.linear.app/mcp');
  expect(text).toContain(`${ORIGIN}/u/<username>`);
  expect(text).toContain('import linear from "/Volumes/mcpfs/servers/linear";');
  expect(text).toContain('linear.listIssues({ team: "ENG" })');
  expect(text).toContain('.filter((i) => i.priority <= 2)');
  expect(text).toContain(`${ORIGIN}/install.sh`);
  expect(text).toContain('/Volumes/mcpfs/servers/');
  expect(text).toContain('/Volumes/mcpfs/skills/');
  expect(text).toContain('/Volumes/mcpfs/workspace/<name>/');

  expect(text).not.toMatch(FORBIDDEN_V1_TERMS);
  expect(text).not.toMatch(INTERNAL_INFRA_JARGON);
  expect(text).not.toContain('/Users/');
});

test('static assets pass through and pages only allow GET and HEAD', async () => {
  expect(handle(new Request(`${ORIGIN}/site.css`))).toBeNull();
  expect(handle(new Request(`${ORIGIN}/install.sh`))).toBeNull();
  expect(handle(new Request(`${ORIGIN}/mcpfs.svg`))).toBeNull();

  const post = mustRespond(new Request(`${ORIGIN}/`, { method: 'POST' }));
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

test('folders, safety list, comparison table, and /Volumes/mcpfs/ tree render cleanly without small micro-captions', () => {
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

  const tree = renderTree();
  expect(tree).toContain('/Volumes/mcpfs/');
  expect(tree).toContain('servers/');
  expect(tree).toContain('skills/');
  expect(tree).toContain('SKILL.md');
  expect(tree).toContain('workspace/');
});

test('install.sh verifies SHA-256, avoids backtick execution in errors, and installs mcpfs / mcpfsd', () => {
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

test('cloudflare.config.ts disables workers.dev & preview URLs and sets mcpfs.leostera.dev only in production', () => {
  const config = readFileSync(join(import.meta.dir, '../cloudflare.config.ts'), 'utf8');
  expect(config).toContain('workersDev: false');
  expect(config).toContain('previewUrls: false');
  expect(config).toContain("domains: local ? [] : ['mcpfs.leostera.dev']");
  expect(config).toContain('ASSETS: bindings.assets()');
});
