import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CAPABILITIES, comparisonTable, renderTree } from '../src/comparison.ts';
import { esc } from '../src/html.ts';
import { INSTALLS } from '../src/landing.ts';
import { NPM_PACKAGE, ORIGIN, REPO_URL } from '../src/onboarding.ts';
import { paint, SESSIONS } from '../src/sessions.ts';
import { handle } from '../src/worker.ts';

function mustRespond(request: Request): Response {
  const response = handle(request);
  if (!response) throw new Error(`Expected worker response for ${request.url}`);
  return response;
}

test('the landing page names mcpfs, shows every walkthrough step, and onboards from llms.txt', async () => {
  const response = mustRespond(new Request(`${ORIGIN}/`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");

  const page = await response.text();
  expect(page).toContain('<h1 id="title">mcpfs</h1>');
  expect(page).toContain('src="/mcpfs.svg"');
  expect(page).toContain(`${ORIGIN}/llms.txt`);
  expect(page).toContain(REPO_URL);
  expect(page).toContain(`https://www.npmjs.com/package/${NPM_PACKAGE}`);
  for (const install of INSTALLS) {
    expect(page).toContain(install.cmd);
  }
  for (const session of SESSIONS) {
    expect(page).toContain(`id="tab-${session.id}"`);
    expect(page).toContain(`role="tabpanel" id="shot-${session.id}"`);
  }
  for (const row of CAPABILITIES) {
    expect(page).toContain(esc(row.capability));
  }
  expect(page).toContain('Pack');
  expect(page.toLowerCase()).not.toContain('bundle');
});

test('llms.txt gives agents real install, auth, Pack, and mount instructions matching the CLI', async () => {
  const response = mustRespond(new Request(`${ORIGIN}/llms.txt`));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/plain');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');

  const text = await response.text();
  for (const section of [
    '## Install',
    '## Authenticate',
    '## Configure & sync a Pack',
    '## Mount natively on macOS',
    '## Work inside a mounted Pack',
    '## Security invariants',
  ]) {
    expect(text).toContain(section);
  }
  expect(text).toContain('npm install -g mcpfs-cli');
  expect(text).toContain(`${ORIGIN}/install.sh`);
  expect(text).toContain('durability-backed Durable Object');
  expect(text).toContain('cat resources/records/team/42');
  expect(text).toContain('SIGHUP');
  expect(text).toContain('Pack');
  expect(text.toLowerCase()).not.toContain('bundle');
  expect(text).not.toContain('/Users/');

  // Every top-level CLI subcommand documented in mount/main.go is covered in /llms.txt.
  const cliSource = readFileSync(join(import.meta.dir, '../../../mount/main.go'), 'utf8');
  for (const subcommand of [
    'login',
    'whoami',
    'logout',
    'add',
    'rm',
    'apply',
    'show',
    'sync',
    'mount',
    'unmount',
    'refresh',
    'status',
    'logs',
  ]) {
    expect(cliSource).toContain(`"${subcommand}"`);
    expect(text).toContain(`mcpfs ${subcommand}`);
  }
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

test('paint escapes HTML and highlights prompts, diffs, comments, and quoted strings', () => {
  expect(paint('$ mcpfs mount <dev>')).toBe('<span class="p">$</span> mcpfs mount &lt;dev&gt;');
  expect(paint('+  "uppercase": true')).toBe('<span class="add">+  &quot;uppercase&quot;: true</span>');
  expect(paint('-  "old": false')).toBe('<span class="del">-  &quot;old&quot;: false</span>');
  expect(paint('# comment <ok>')).toBe('<span class="c"># comment &lt;ok&gt;</span>');
  expect(paint('diff --git a/x b/x')).toBe('<span class="d">diff --git a/x b/x</span>');
  expect(paint('name "dev"')).toBe('name <span class="s">&quot;dev&quot;</span>');
});

test('comparison table and tree include screen-reader labels and projected paths', () => {
  const table = comparisonTable();
  expect(table).toContain('<span class="sr">supported</span>');
  expect(table).toContain('<span class="sr">partial</span>');
  expect(table).toContain('<span class="sr">not supported</span>');
  expect(table).toContain('mcpfs mount');
  expect(table).toContain('git clone');

  const tree = renderTree();
  expect(tree).toContain('~/mcpfs/dev/');
  expect(tree).toContain('records/team/:id');
  expect(tree).toContain('incident-triage/SKILL.md');
  expect(tree).toContain('.mcpfs/');
});

test('install.sh verifies SHA-256 and points to leostera/mcpfs and mcpfs-cli', () => {
  const script = readFileSync(join(import.meta.dir, '../public/install.sh'), 'utf8');
  expect(script.startsWith('#!/bin/sh\n')).toBe(true);
  expect(script).toContain('set -eu');
  expect(script).toContain('leostera/mcpfs');
  expect(script).toContain('sha256sum');
  expect(script).toContain('shasum -a 256');
  expect(script).toContain('npm install -g mcpfs-cli');
});

test('cloudflare.config.ts disables workers.dev & preview URLs and sets mcpfs.leostera.dev only in production', () => {
  const config = readFileSync(join(import.meta.dir, '../cloudflare.config.ts'), 'utf8');
  expect(config).toContain('workersDev: false');
  expect(config).toContain('previewUrls: false');
  expect(config).toContain("domains: local ? [] : ['mcpfs.leostera.dev']");
  expect(config).toContain('ASSETS: bindings.assets()');
});
