import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { acceptanceSteps, prerequisiteProblems, repositoryRoot, runAcceptance } from "./offline-acceptance.mjs";

// The harness executes no checks, network calls or package managers. Child outcomes
// are controlled here; the CLI tests below use only --help / invalid arguments.
function harness({ missing = [], nodeVersion = "22.18.0", bunMissing = false, gitMissing = false, outcome, drift, dirty = "" } = {}) {
  const root = "/synthetic checkout with spaces";
  const calls = [];
  const logs = [];
  let gitCalls = 0;
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    if (command === "bun" && args[0] === "--version") {
      return bunMissing ? { status: null, error: new Error("ENOENT") } : { status: 0, stdout: "1.4.4\n" };
    }
    if (command === "git") {
      if (gitMissing) return { status: 128, stdout: "" };
      const after = gitCalls++ >= 3;
      const key = args.includes("status") ? "status" : args.includes("--abbrev-ref") ? "branch" : "head";
      const identity = { head: "a".repeat(40), branch: "feat/next", status: dirty, ...(after ? drift : {}) };
      return { status: 0, stdout: identity[key] };
    }
    return outcome?.(calls.filter((call) => call.options.stdio === "inherit").length - 1) ?? { status: 0 };
  };
  const code = runAcceptance({ root, run, exists: (path) => !missing.some((part) => path.endsWith(part)), nodeVersion, log: (line) => logs.push(line) });
  return { code, calls, logs: logs.join("\n"), checks: calls.filter((call) => call.options.stdio === "inherit") };
}

test("plan covers runner, both root typechecks, all root tests, separate groceries, Maps, and SemGuard", () => {
  const steps = acceptanceSteps("/checkout", "/local/node");
  assert.equal(steps.length, 8);
  assert.deepEqual(steps.map((step) => step.name), [
    "Acceptance runner contracts", "Root Worker typecheck", "Root web typecheck", "Root tests",
    "Separate groceries typecheck", "Separate groceries tests", "Maps offline readiness", "SemGuard check",
  ]);
  assert.deepEqual(steps[0].args, ["--test", "scripts/offline-acceptance.test.mjs", "scripts/offline-acceptance.qa.test.mjs"]);
  assert.equal(steps[3].cwd, "/checkout/packages/mcpfs-server");
  assert.equal(steps[5].cwd, "/checkout/integrations/groceries");
  assert.deepEqual(steps[3].args, ["/checkout/packages/mcpfs-server/node_modules/vitest/vitest.mjs", "run", "--maxWorkers=4"]);
  assert.deepEqual(steps[5].args, ["/checkout/integrations/groceries/node_modules/vitest/vitest.mjs", "run"]);
  assert.deepEqual(steps[6].args, ["test", "docs/google-maps/readiness.test.ts"]);
  assert.equal(steps[7].cwd, "/checkout");
  assert.equal(steps[7].command, "/local/node");
  assert.deepEqual(steps[7].args, ["/checkout/node_modules/semguard/bin/semguard", "check", "--no-server"]);
  assert.ok(steps.every((step) => !["npm", "pnpm", "npx", "mcpfs", "cf"].includes(step.command)));
});

test("preflight reports root SemGuard, both separately provisioned dependency trees and generated types", () => {
  const problems = prerequisiteProblems("/checkout", { exists: () => false, nodeVersion: "22.18.0" });
  assert.equal(problems.length, 6);
  assert.match(problems.join("\n"), /packages\/mcpfs-server/);
  assert.match(problems.join("\n"), /integrations\/groceries/);
  assert.match(problems.join("\n"), /node_modules\/semguard\/bin\/semguard/);
  assert.match(problems.join("\n"), /pnpm types/);
});

for (const version of ["18.20.0", "22.5.9", "22.17.0", "23.0.0", "23.5.0", "invalid"]) {
  test(`unsupported Node ${version} blocks all checks`, () => {
    const result = harness({ nodeVersion: version });
    assert.equal(result.code, 2);
    assert.equal(result.checks.length, 0);
    assert.match(result.logs, /Node.js 22.18\+, 23.6\+, or 24\+/);
  });
}

for (const missing of [
  "packages/mcpfs-server/node_modules/typescript/bin/tsc",
  "integrations/groceries/node_modules/vitest/vitest.mjs",
  "node_modules/semguard/bin/semguard",
  ".cloudflare/types/index.d.ts",
]) {
  test(`missing ${missing} blocks without installing or partial success`, () => {
    const result = harness({ missing: [missing] });
    assert.equal(result.code, 2);
    assert.equal(result.checks.length, 0);
    assert.match(result.logs, /BLOCKED: no checks ran/);
    assert.ok(result.calls.every((call) => ["git", "bun"].includes(call.command)));
  });
}

for (const condition of ["bunMissing", "gitMissing"]) {
  test(`${condition} blocks all checks`, () => {
    const result = harness({ [condition]: true });
    assert.equal(result.code, 2);
    assert.equal(result.checks.length, 0);
    assert.match(result.logs, /PREREQUISITE:/);
  });
}

for (const nodeVersion of ["22.18.0", "23.6.0", "24.0.0", "26.13.0"]) {
  test(`native TypeScript boundary ${nodeVersion} passes preflight`, () => {
    assert.deepEqual(prerequisiteProblems("/checkout", { exists: () => true, nodeVersion }), []);
  });
}

test("successful plan prints exact identity, runs every check with inherited output, and returns zero", () => {
  const result = harness();
  assert.equal(result.code, 0);
  assert.equal(result.checks.length, 8);
  assert.match(result.logs, new RegExp(`HEAD: ${"a".repeat(40)}`));
  assert.match(result.logs, /Branch: feat\/next\nWorktree: clean/);
  assert.match(result.logs, /PASS: all offline acceptance/);
  assert.ok(result.checks.every((call) => call.options.timeout === 300_000 && !call.options.shell));
});

for (const index of [0, 1, 2, 3, 4, 5, 6, 7]) {
  test(`failure in check ${index + 1} propagates while remaining checks still run`, () => {
    const result = harness({ outcome: (i) => ({ status: i === index ? 42 : 0 }) });
    assert.equal(result.code, 1);
    assert.equal(result.checks.length, 8);
    assert.match(result.logs, /FAIL \(exit 42\)/);
    assert.doesNotMatch(result.logs, /PASS: all offline acceptance/);
  });
}

test("spawn failure never becomes a pass", () => {
  const result = harness({ outcome: (i) => i === 3 ? { status: null, error: new Error("ENOENT") } : { status: 0 } });
  assert.equal(result.code, 1);
  assert.equal(result.checks.length, 8);
  assert.match(result.logs, /FAIL \(ENOENT\)/);
});

test("timeout remains a failure and still checks other independent scopes", () => {
  const result = harness({ outcome: (i) => i === 3 ? { status: null, signal: "SIGTERM", error: new Error("ETIMEDOUT") } : { status: 0 } });
  assert.equal(result.code, 1);
  assert.equal(result.checks.length, 8);
  assert.match(result.logs, /FAIL \(ETIMEDOUT\)/);
});

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGKILL", 1]]) {
  test(`${signal} stops scheduling checks and propagates interruption`, () => {
    const result = harness({ outcome: () => ({ status: null, signal }) });
    assert.equal(result.code, code);
    assert.equal(result.checks.length, 1);
    assert.equal(result.logs.match(/NOT RUN \(interrupted\)/g).length, 7);
    assert.doesNotMatch(result.logs, /PASS: all offline acceptance/);
  });
}

for (const drift of [{ head: "b".repeat(40) }, { branch: "other" }, { status: " M package.json" }]) {
  test(`checkout ${Object.keys(drift)[0]} drift fails otherwise green checks`, () => {
    const result = harness({ drift });
    assert.equal(result.code, 1);
    assert.match(result.logs, /changed during acceptance/);
  });
}

test("an explicitly labelled stable dirty tree is testable, not represented as clean", () => {
  const result = harness({ dirty: " M package.json" });
  assert.equal(result.code, 0);
  assert.match(result.logs, /Worktree: DIRTY\n M package.json/);
});

test("CLI help works from outside the repository without dependencies or checks", () => {
  const result = spawnSync(process.execPath, [join(repositoryRoot, "scripts/offline-acceptance.mjs"), "--help"], { cwd: "/tmp", encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage:/);
  assert.doesNotMatch(result.stdout, /RUN:/);
});

test("CLI rejects unknown options rather than silently skipping scope", () => {
  const result = spawnSync(process.execPath, [join(repositoryRoot, "scripts/offline-acceptance.mjs"), "--skip-maps"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown arguments/);
  assert.doesNotMatch(result.stdout, /RUN:/);
});
