import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { acceptanceSteps, prerequisiteProblems, runAcceptance } from "./offline-acceptance.mjs";

// These are disposable synthetic checkouts, NOT provisioned product dependencies.
// Real Node/Bun/Git subprocesses run stand-in local scopes. No network, package
// installation, credential environment, production state or real suite retries.
function executableOnPath(name, path) {
  for (const directory of path.split(delimiter)) {
    const candidate = resolve(directory || ".", name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch (error) {
      if (!["ENOENT", "EACCES", "ENOTDIR"].includes(error.code)) throw error;
    }
  }
  throw new Error(`Required local executable not on PATH: ${name}`);
}

function fixture(t, { omit } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "mcpfs-acceptance-qa-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, "checkout with spaces");
  const trace = join(directory, "executed-scopes.txt");
  mkdirSync(root);
  // Preserve executable discovery, not caller credentials/configuration. To prove
  // absent Bun deterministically, construct a separate PATH containing only Git.
  const executablePath = process.env.PATH ?? "";
  const gitOnlyPath = join(directory, "git-only-bin");
  mkdirSync(gitOnlyPath);
  symlinkSync(executableOnPath("git", executablePath), join(gitOnlyPath, "git"));
  const env = {
    PATH: executablePath,
    HOME: directory,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    QA_TRACE: trace,
  };
  const save = (path, content) => {
    if (path === omit) return;
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const finish = `
    fs.appendFileSync(process.env.QA_TRACE, step + "\\n");
    if (process.env.QA_DRIFT === step) fs.writeFileSync("qa-created-during-run.txt", "synthetic");
    if (process.env.QA_SIGNAL === step) process.kill(process.pid, process.env.QA_SIGNAL_KIND ?? "SIGTERM");
    if (process.env.QA_FAIL === step) process.exit(42);
  `;
  const commonJs = (expression) => `const fs = require("node:fs"); const step = ${expression}; ${finish}`;
  const esm = (name) => `import fs from "node:fs"; const step = ${JSON.stringify(name)}; ${finish}`;
  save("scripts/offline-acceptance.test.mjs", `${esm("Acceptance runner contracts")}\nimport { test } from "node:test"; test("synthetic contract", () => {});`);
  // The widened runner may explicitly execute its independent contracts too.
  // This harmless stand-in must not recurse or record the scope a second time.
  save("scripts/offline-acceptance.qa.test.mjs", `import { test } from "node:test"; test("synthetic extra contract", () => {});`);
  save("packages/mcpfs-server/node_modules/typescript/bin/tsc", commonJs(`process.argv.includes("-p") ? "Root web typecheck" : "Root Worker typecheck"`));
  save("packages/mcpfs-server/node_modules/vitest/vitest.mjs", esm("Root tests"));
  save("integrations/groceries/node_modules/typescript/bin/tsc", commonJs(JSON.stringify("Separate groceries typecheck")));
  save("integrations/groceries/node_modules/vitest/vitest.mjs", esm("Separate groceries tests"));
  save("packages/mcpfs-server/.cloudflare/types/index.d.ts", "// synthetic declaration\n");
  save("node_modules/semguard/bin/semguard", commonJs(JSON.stringify("SemGuard check")));
  save("docs/google-maps/readiness.test.ts", `${esm("Maps offline readiness")}\nimport { test } from "bun:test"; test("synthetic Maps scope", () => {});`);

  const git = (args) => {
    const result = spawnSync("git", ["-C", root, ...args], { env, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
  };
  git(["init", "-q", "-b", "qa-synthetic"]);
  git(["add", "."]);
  git(["-c", "user.name=Synthetic QA", "-c", "user.email=qa@example.test", "commit", "-qm", "synthetic scopes"]);

  const execute = (extraEnv = {}, options = {}) => {
    const logs = [];
    const launches = [];
    let gitCalls = 0;
    const code = runAcceptance({
      root,
      nodeVersion: options.nodeVersion,
      log: (line) => logs.push(line),
      run: (command, args, config) => {
        launches.push({ command, args, config });
        if (command === "git" && gitCalls++ >= 3 && options.finalGitMissing) return { status: 128, stdout: "" };
        return spawnSync(command, args, {
          ...config,
          stdio: config.stdio === "inherit" ? "pipe" : config.stdio,
          env: { ...env, ...extraEnv },
        });
      },
    });
    let executed = [];
    try { executed = readFileSync(trace, "utf8").trim().split("\n"); } catch (error) { if (error.code !== "ENOENT") throw error; }
    return { code, logs: logs.join("\n"), launches, executed };
  };
  return { root, execute, gitOnlyPath };
}

const names = acceptanceSteps("/synthetic").map((step) => step.name);

for (const version of ["23.0.0", "23.5.0"]) {
  test(`native TypeScript prerequisite rejects pre-default Node ${version}`, (t) => {
    const { execute } = fixture(t);
    const result = execute({}, { nodeVersion: version });
    assert.equal(result.code, 2, result.logs);
    assert.deepEqual(result.executed, []);
    assert.match(result.logs, /PREREQUISITE:/);
  });
}

for (const nodeVersion of ["22.18.0", "23.6.0", "24.0.0", "26.13.0"]) {
  test(`native TypeScript prerequisite accepts supported Node ${nodeVersion}`, () => {
    assert.deepEqual(prerequisiteProblems("/synthetic", { exists: () => true, nodeVersion }), []);
  });
}

test("real subprocess orchestration runs all eight exact scopes from paths containing spaces", (t) => {
  const { root, execute } = fixture(t);
  const result = execute();
  assert.equal(result.code, 0, result.logs);
  assert.deepEqual(result.executed, names);
  assert.match(result.logs, /Branch: qa-synthetic\nWorktree: clean/);
  assert.match(result.logs, /PASS: all offline acceptance checks/);
  const checks = result.launches.filter((call) => call.config.stdio === "inherit");
  assert.deepEqual(checks.map(({ command, args, config }) => ({ command, args, cwd: config.cwd })), acceptanceSteps(root).map(({ command, args, cwd }) => ({ command, args, cwd })));
  assert.ok(checks.every((call) => call.config.timeout === 300_000 && !call.config.shell));
  assert.ok(result.launches.every(({ command }) => ["git", "bun", process.execPath].includes(command)));
});

for (const name of names) {
  test(`real failure in ${name} cannot become green and does not skip independent scopes`, (t) => {
    const { execute } = fixture(t);
    const result = execute({ QA_FAIL: name });
    assert.equal(result.code, 1, result.logs);
    assert.deepEqual(result.executed, names);
    assert.match(result.logs, /FAIL \(exit (1|42)\)/);
    assert.doesNotMatch(result.logs, /PASS: all offline acceptance checks/);
  });
}

for (const omit of [
  "packages/mcpfs-server/node_modules/typescript/bin/tsc",
  "packages/mcpfs-server/node_modules/vitest/vitest.mjs",
  "integrations/groceries/node_modules/typescript/bin/tsc",
  "integrations/groceries/node_modules/vitest/vitest.mjs",
  "node_modules/semguard/bin/semguard",
  "packages/mcpfs-server/.cloudflare/types/index.d.ts",
]) {
  test(`actual missing prerequisite ${omit} blocks all eight scopes`, (t) => {
    const { execute } = fixture(t, { omit });
    const result = execute();
    assert.equal(result.code, 2, result.logs);
    assert.deepEqual(result.executed, []);
    assert.match(result.logs, /BLOCKED: no checks ran/);
    assert.ok(result.launches.every(({ command }) => ["git", "bun"].includes(command)));
  });
}

test("actual absent Bun blocks rather than installing/falling back", (t) => {
  const { execute, gitOnlyPath } = fixture(t);
  const result = execute({ PATH: gitOnlyPath });
  assert.equal(result.code, 2, result.logs);
  assert.deepEqual(result.executed, []);
  assert.match(result.logs, /Bun must already be installed/);
});

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGKILL", 1]]) {
  test(`actual child ${signal} propagates ${code} and marks remaining scopes not run`, (t) => {
    const { execute } = fixture(t);
    const result = execute({ QA_SIGNAL: "Root tests", QA_SIGNAL_KIND: signal });
    assert.equal(result.code, code, result.logs);
    assert.deepEqual(result.executed, names.slice(0, 4));
    assert.equal(result.logs.match(/NOT RUN \(interrupted\)/g)?.length, 4);
    assert.doesNotMatch(result.logs, /PASS: all offline acceptance checks/);
  });
}

test("actual worktree drift fails after green scopes", (t) => {
  const { execute } = fixture(t);
  const result = execute({ QA_DRIFT: "Root tests" });
  assert.equal(result.code, 1, result.logs);
  assert.deepEqual(result.executed, names);
  assert.match(result.logs, /HEAD, branch or worktree status changed/);
});

test("missing final Git evidence cannot certify otherwise green scopes", (t) => {
  const { execute } = fixture(t);
  const result = execute({}, { finalGitMissing: true });
  assert.equal(result.code, 1, result.logs);
  assert.deepEqual(result.executed, names);
  assert.match(result.logs, /Git checkout metadata unavailable/);
  assert.doesNotMatch(result.logs, /PASS: all offline acceptance checks/);
});
