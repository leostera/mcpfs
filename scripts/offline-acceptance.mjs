#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stepTimeoutMs = 5 * 60 * 1000;

export function acceptanceSteps(root, node = process.execPath) {
  const worker = join(root, "packages/mcpfs-server");
  const groceries = join(root, "integrations/groceries");
  const tsc = (cwd) => join(cwd, "node_modules/typescript/bin/tsc");
  const vitest = (cwd) => join(cwd, "node_modules/vitest/vitest.mjs");
  const semguard = join(root, "node_modules/semguard/bin/semguard");
  return [
    { name: "Acceptance runner contracts", cwd: root, command: node, args: ["--test", "scripts/offline-acceptance.test.mjs", "scripts/offline-acceptance.qa.test.mjs"] },
    { name: "Root Worker typecheck", cwd: worker, command: node, args: [tsc(worker), "--noEmit"] },
    { name: "Root web typecheck", cwd: worker, command: node, args: [tsc(worker), "--noEmit", "-p", "tsconfig.web.json"] },
    { name: "Root tests", cwd: worker, command: node, args: [vitest(worker), "run", "--maxWorkers=4"] },
    { name: "Separate groceries typecheck", cwd: groceries, command: node, args: [tsc(groceries), "--noEmit"] },
    { name: "Separate groceries tests", cwd: groceries, command: node, args: [vitest(groceries), "run"] },
    { name: "Maps offline readiness", cwd: root, command: "bun", args: ["test", "docs/google-maps/readiness.test.ts"] },
    { name: "SemGuard check", cwd: root, command: node, args: [semguard, "check", "--no-server"] },
  ];
}

export function prerequisiteProblems(root, { exists = existsSync, nodeVersion = process.versions.node } = {}) {
  const problems = [];
  const [major, minor] = nodeVersion.split(".").map(Number);
  const nativeTypeScriptAvailable = (major === 22 && minor >= 18) || (major === 23 && minor >= 6) || major >= 24;
  if (!nativeTypeScriptAvailable) problems.push("Native TypeScript requires Node.js 22.18+, 23.6+, or 24+ for groceries CLI tests.");
  for (const subtree of ["packages/mcpfs-server", "integrations/groceries"]) {
    for (const file of ["typescript/bin/tsc", "vitest/vitest.mjs"]) {
      if (!exists(join(root, subtree, "node_modules", file))) {
        problems.push(`Missing ${subtree}/node_modules/${file}; provision this dependency tree explicitly first.`);
      }
    }
  }
  if (!exists(join(root, "node_modules/semguard/bin/semguard"))) {
    problems.push("Missing node_modules/semguard/bin/semguard; provision root workspace dependencies explicitly first.");
  }
  if (!exists(join(root, "packages/mcpfs-server/.cloudflare/types/index.d.ts"))) {
    problems.push("Missing generated Worker declarations; run pnpm types explicitly first.");
  }
  return problems;
}

function gitIdentity(root, run) {
  const git = (args) => {
    const result = run("git", ["-C", root, ...args], { encoding: "utf8", timeout: 10_000 });
    if (result.error || result.status !== 0) throw new Error("Git checkout metadata unavailable (git must be installed).");
    return result.stdout.trimEnd();
  };
  return {
    head: git(["rev-parse", "HEAD"]),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
    status: git(["status", "--porcelain=v1", "--untracked-files=normal"]),
  };
}

function reportIdentity(identity, log) {
  log(`HEAD: ${identity.head}\nBranch: ${identity.branch}\nWorktree: ${identity.status ? "DIRTY" : "clean"}`);
  if (identity.status) log(identity.status);
}

export function runAcceptance({ root = repositoryRoot, run = spawnSync, exists = existsSync, log = console.log, nodeVersion = process.versions.node } = {}) {
  log(`Offline acceptance: ${root}`);
  log("Local fixtures only. No install, provider probes, deployment or live smoke commands.\n");
  const problems = prerequisiteProblems(root, { exists, nodeVersion });
  const bun = run("bun", ["--version"], { encoding: "utf8", timeout: 10_000 });
  if (bun.error || bun.status !== 0) problems.push("Bun must already be installed and on PATH for Maps readiness tests.");
  let before;
  try {
    before = gitIdentity(root, run);
    reportIdentity(before, log);
  } catch (error) {
    problems.push(error.message);
  }
  if (problems.length) {
    for (const problem of problems) log(`PREREQUISITE: ${problem}`);
    log("BLOCKED: no checks ran. See docs/tooling/offline-acceptance.md. Nothing was installed.");
    return 2;
  }
  log(`Node ${nodeVersion}; Bun ${bun.stdout.trim()}; per-check timeout ${stepTimeoutMs / 1000}s`);

  const results = [];
  let interrupted = null;
  for (const step of acceptanceSteps(root)) {
    if (interrupted) {
      results.push({ name: step.name, status: "NOT RUN (interrupted)" });
      continue;
    }
    log(`\nRUN: ${step.name}\n  cwd: ${step.cwd}\n  ${[step.command, ...step.args].map((part) => JSON.stringify(part)).join(" ")}`);
    const result = run(step.command, step.args, { cwd: step.cwd, stdio: "inherit", timeout: stepTimeoutMs });
    const passed = !result.error && result.status === 0 && !result.signal;
    const detail = result.error?.message ?? (result.signal ? `signal ${result.signal}` : `exit ${result.status}`);
    const status = passed ? "PASS" : `FAIL (${detail})`;
    results.push({ name: step.name, status });
    log(`${status}: ${step.name}`);
    if (result.signal && !result.error) interrupted = result.signal;
  }

  let unchanged = false;
  try {
    const after = gitIdentity(root, run);
    log("\nFinal checkout:");
    reportIdentity(after, log);
    unchanged = JSON.stringify(before) === JSON.stringify(after);
  } catch (error) {
    log(error.message);
  }
  log("\nAcceptance summary:");
  for (const result of results) log(`  ${result.status}: ${result.name}`);
  if (!unchanged) log("FAIL: HEAD, branch or worktree status changed during acceptance; rerun on a stable checkout.");
  if (interrupted) return interrupted === "SIGINT" ? 130 : interrupted === "SIGTERM" ? 143 : 1;
  const passed = unchanged && results.every((result) => result.status === "PASS");
  log(passed ? "PASS: all offline acceptance checks. This is not live-provider or release approval." : "FAIL: offline acceptance incomplete or failed.");
  return passed ? 0 : 1;
}

export function main(args = process.argv.slice(2)) {
  if (args.length === 1 && args[0] === "--help") {
    console.log("Usage: node scripts/offline-acceptance.mjs\nRun root, separate groceries, Maps, and SemGuard offline checks with existing local dependencies.\nSee docs/tooling/offline-acceptance.md for prerequisites and scope.");
    return 0;
  }
  if (args.length) {
    console.error(`Unknown arguments: ${args.join(" ")}. Use --help.`);
    return 2;
  }
  return runAcceptance();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
