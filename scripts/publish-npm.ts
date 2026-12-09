#!/usr/bin/env bun
/**
 * Builds TypeScript workspace packages with plain `tsc -b tsconfig.build.json`
 * and publishes them to npm in topological order via `bun publish --access public`.
 *
 * Usage:
 *   bun run publish:npm --dry-run
 *   bun run publish:npm
 */

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const dryRun = process.argv.includes("--dry-run");
const extraArgs = process.argv.slice(2).filter((arg) => arg !== "--dry-run");

const PACKAGES_IN_ORDER = ["mcpfs-server"] as const;

interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCapture(cmd: readonly string[], cwd: string): CommandResult {
  const proc = Bun.spawnSync([...cmd], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function isAlreadyPublished(name: string, version: string): boolean {
  const res = runCapture(["npm", "view", `${name}@${version}`, "version"], REPO_ROOT);
  return res.exitCode === 0 && res.stdout.trim() === version;
}

// 1. Ensure Cloudflare runtime types exist, then compile all TS packages via plain tsc -b.
process.stdout.write("[mcpfs] generating worker types and compiling packages via tsc -b...\n");
const typesRes = runCapture(["pnpm", "--dir", "packages/mcpfs-server", "types"], REPO_ROOT);
if (typesRes.exitCode !== 0) {
  process.stderr.write(typesRes.stdout);
  process.stderr.write(typesRes.stderr);
  process.exit(typesRes.exitCode);
}

const buildRes = runCapture(
  ["pnpm", "--dir", "packages/mcpfs-server", "exec", "tsc", "-b", "--force", "../../tsconfig.build.json"],
  REPO_ROOT,
);
if (buildRes.exitCode !== 0) {
  process.stderr.write(buildRes.stdout);
  process.stderr.write(buildRes.stderr);
  process.exit(buildRes.exitCode);
}

// 2. Read manifests in parallel, then publish in topological order.
const manifests = await Promise.all(
  PACKAGES_IN_ORDER.map(async (dir) => {
    const pkgDir = join(REPO_ROOT, "packages", dir);
    const raw = await readFile(join(pkgDir, "package.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    const nameVal =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "name") : undefined;
    const verVal =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "version") : undefined;
    return {
      pkgDir,
      name: typeof nameVal === "string" ? nameVal : dir,
      version: typeof verVal === "string" ? verVal : "0.0.0",
    };
  }),
);

for (const { pkgDir, name, version } of manifests) {
  if (!dryRun && isAlreadyPublished(name, version)) {
    process.stdout.write(`[skip] ${name}@${version} already on npm\n`);
    continue;
  }

  const cmd = [
    "bun",
    "publish",
    "--access",
    "public",
    ...(dryRun ? ["--dry-run"] : []),
    ...extraArgs,
  ];
  process.stdout.write(`[${dryRun ? "dry-run" : "publish"}] ${name}@${version}\n`);
  const proc = Bun.spawnSync(cmd, {
    cwd: pkgDir,
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (proc.exitCode !== 0) {
    process.stderr.write(`Failed to publish ${name}@${version} (exit ${proc.exitCode})\n`);
    process.exit(proc.exitCode);
  }
}

process.stdout.write(
  `[mcpfs] ${dryRun ? "dry-run complete" : "published all workspace npm packages"}!\n`,
);
