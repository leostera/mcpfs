import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const cli = require.resolve("semguard/bin/semguard");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).devDependencies.semguard;
const env = { ...process.env };
delete env.SEMGUARD_BIN;

function run(args, cwd) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd, env, encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test("pinned SemGuard loads every project rule and rejects a custom-rule violation", (t) => {
  const installed = run(["--version"], root);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(installed.stdout.trim(), `semguard ${version}`);

  const fixture = mkdtempSync(join(tmpdir(), "mcpfs-semguard-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  cpSync(join(root, "semguard.toml"), join(fixture, "semguard.toml"));
  cpSync(join(root, ".semguard"), join(fixture, ".semguard"), { recursive: true });
  const source = join(fixture, "packages/mcpfs-server/src");
  mkdirSync(source, { recursive: true });
  const file = join(source, "fixture.ts");
  writeFileSync(file, "export const answer = 42;\n");

  const args = ["check", "--root", fixture, "--no-server", "--no-cache", "--format", "json"];
  const clean = run(args, fixture);
  assert.equal(clean.status, 0, clean.stderr || clean.stdout);
  const report = JSON.parse(clean.stdout);
  assert.equal(report.passed, true);
  const projectRules = report.rules.filter((rule) => rule.path.startsWith(".semguard/rules/"));
  const ruleFiles = readdirSync(join(root, ".semguard/rules")).filter((name) => name.endsWith(".dl"));
  const byName = (a, b) => a.localeCompare(b);
  assert.deepEqual(projectRules.map((rule) => rule.name).sort(byName), ruleFiles.map((name) => name.slice(0, -3)).sort(byName));

  writeFileSync(file, 'console.log("must be rejected");\n');
  const rejected = run(args, fixture);
  assert.equal(rejected.status, 1, rejected.stderr || rejected.stdout);
  const failure = JSON.parse(rejected.stdout);
  assert.equal(failure.passed, false);
  assert.ok(failure.violations.some((violation) =>
    violation.rule === "no-console-log-in-server-or-web" &&
    violation.severity === "error" && violation.file === "packages/mcpfs-server/src/fixture.ts"));
});
