import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CAPABILITIES,
  comparisonTable,
  FOLDERS,
  renderFolders,
  renderSafetyGrid,
  renderTree,
  SAFETY_BOUNDARIES,
} from '../src/comparison.ts';
import { esc } from '../src/html.ts';
import { INSTALLS, QUICKSTART_COMMANDS } from '../src/landing.ts';
import { NPM_PACKAGE, ORIGIN, REPO_URL } from '../src/onboarding.ts';
import { paint, SESSIONS } from '../src/sessions.ts';
import { handle } from '../src/worker.ts';

const FORBIDDEN_V1_TERMS = /\b(bundles?|packs?)\b/i;
const INTERNAL_CLI_JARGON = /\b(AccountDO|AES-GCM|Unix socket|mcpfsd|Keychain|Durable Object)\b/i;

function mustRespond(request: Request): Response {
  const response = handle(request);
  if (!response) throw new Error(`Expected worker response for ${request.url}`);
  return response;
}

test('the landing page reflects the v2 zero-friction setup and Anthropic code-mode architecture', async () => {
  const response = mustRespond(new Request(`${ORIGIN}/`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");

  const page = await response.text();
  expect(page).toContain('<h1 id="title">mcpfs</h1>');
  expect(page).toContain('src="/mcpfs.svg"');
  expect(page).toContain('Code execution with MCP');
  expect(page).toContain('Cloudflare Artifacts');
  expect(page).toContain('/Volumes/mcpfs/');
  expect(page).toContain('git clone');
  expect(page).toContain('Cloudflare Sandbox');
  expect(page).toContain(`${ORIGIN}/llms.txt`);
  expect(page).toContain(`${ORIGIN}/u/`);
  expect(page).toContain(REPO_URL);
  expect(page).toContain(`https://www.npmjs.com/package/${NPM_PACKAGE}`);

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

  // Install tabs, walkthrough steps, 3 Artifacts folders, secret safety boundaries, and comparison rows.
  expect(INSTALLS[0].cmd).toBe('npx mcpfs-cli setup');
  for (const install of INSTALLS) {
    expect(page).toContain(install.cmd);
  }
  for (const session of SESSIONS) {
    expect(page).toContain(`id="tab-${session.id}"`);
    expect(page).toContain(`role="tabpanel" id="shot-${session.id}"`);
  }
  for (const folder of FOLDERS) {
    expect(page).toContain(esc(folder.path));
  }
  for (const boundary of SAFETY_BOUNDARIES) {
    expect(page).toContain(esc(boundary.title));
  }
  for (const row of CAPABILITIES) {
    expect(page).toContain(esc(row.capability));
  }

  // Varlock-grade secret safety copy (in the security section, outside CLI outputs).
  expect(page).toContain('Schemas for agents, secrets for humans');
  expect(page).toContain('macOS Keychain');
  expect(page).toContain('Unix socket');
  expect(page).toContain('AccountDO');
  expect(page).toContain('AES-GCM');
  expect(page).toContain('&gt;=12 chars');
  expect(page).toContain('leak-scans');

  // Zero "bundles" or "packs" anywhere in v2 copy.
  expect(page).not.toMatch(FORBIDDEN_V1_TERMS);
});

test('user-facing CLI walkthrough outputs stay free of internal infra jargon and show email -> code -> username -> mount', () => {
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
    if (session.look === 'terminal') {
      expect(session.text).not.toMatch(INTERNAL_CLI_JARGON);
    }
  }
});

test('llms.txt teaches agents the v2 npx mcpfs-cli setup flow, /Volumes/mcpfs/ layout, and secret safety', async () => {
  const response = mustRespond(new Request(`${ORIGIN}/llms.txt`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/plain');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');

  const text = await response.text();
  for (const section of [
    '## Quickstart (2 commands)',
    '## The 3 Artifacts-backed folders under /Volumes/mcpfs/',
    '## Cloudflare Sandboxes & CI (git clone)',
    '## CLI commands',
    '## Varlock-grade secret safety',
  ]) {
    expect(text).toContain(section);
  }

  // 2-command quickstart + email/code/username setup flow + TypeScript import snippet.
  expect(text).toContain('npx mcpfs-cli setup');
  expect(text).toContain('mcpfs add linear https://mcp.linear.app/mcp');
  expect(text).toContain(`${ORIGIN}/u/<username>`);
  expect(text).toContain('import linear from "/Volumes/mcpfs/servers/linear";');
  expect(text).toContain('linear.listIssues({ team: "ENG" })');
  expect(text).toContain('.filter((i) => i.priority <= 2)');
  expect(text).toContain(`${ORIGIN}/install.sh`);

  // 3 Artifacts-backed folders.
  expect(text).toContain('/Volumes/mcpfs/servers/');
  expect(text).toContain('/Volumes/mcpfs/skills/');
  expect(text).toContain('/Volumes/mcpfs/workspace/<folder>/');
  expect(text).toContain('repo.fork()');

  // Varlock-grade secret safety invariants.
  expect(text).toContain('Schemas for agents, secrets for humans');
  expect(text).toContain('macOS Keychain');
  expect(text).toContain('Unix socket');
  expect(text).toContain('AccountDO');
  expect(text).toContain('AES-GCM');
  expect(text).toContain('>=12 chars');
  expect(text).toContain('leak-scans');

  // Zero v1 terminology or local machine paths.
  expect(text).not.toMatch(FORBIDDEN_V1_TERMS);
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

test('folders, secret safety grid, comparison table, and /Volumes/mcpfs/ tree render cleanly', () => {
  const folders = renderFolders();
  expect(folders).toContain('/Volumes/mcpfs/servers/');
  expect(folders).toContain('/Volumes/mcpfs/skills/');
  expect(folders).toContain('/Volumes/mcpfs/workspace/&lt;folder&gt;/');
  expect(folders).toContain('repo.fork()');

  const safety = renderSafetyGrid();
  expect(safety).toContain('macOS Keychain');
  expect(safety).toContain('local Unix socket');
  expect(safety).toContain('AES-GCM');
  expect(safety).toContain('leak-scans');

  const table = comparisonTable();
  expect(table).toContain('<span class="sr">supported</span>');
  expect(table).toContain('<span class="sr">not supported</span>');
  expect(table).toContain('/Volumes/mcpfs/');
  expect(table).toContain('git clone');

  const tree = renderTree();
  expect(tree).toContain('/Volumes/mcpfs/');
  expect(tree).toContain('client.ts');
  expect(tree).toContain('servers/');
  expect(tree).toContain('skills/');
  expect(tree).toContain('SKILL.md');
  expect(tree).toContain('workspace/');
  expect(tree).toContain('repo.fork()');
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
