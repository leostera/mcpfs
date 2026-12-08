#!/usr/bin/env node
"use strict";
// Runs the platform's native Rust binary. On first run it first attempts to
// replace itself atomically with that binary, so every subsequent run starts
// natively with zero Node overhead.
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { binaryPath } = require("../lib/platform.js");
const { tryOptimize } = require("../lib/optimize.js");

function resolveBinaryOrExit() {
  try {
    return binaryPath();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`mcpfs: ${message}`);
    process.exit(1);
  }
}

const binary = resolveBinaryOrExit();
// A read-only install keeps this Node launcher; it still works identically.
tryOptimize();

function run() {
  return spawnSync(binary, process.argv.slice(2), { stdio: "inherit" });
}

let result = run();
if (result.error?.code === "EACCES") {
  fs.chmodSync(binary, 0o755);
  result = run();
}
if (result.error) {
  console.error(`mcpfs: cannot run ${binary}: ${result.error.message}`);
  process.exit(1);
}
if (result.signal) {
  process.kill(process.pid, result.signal);
}
process.exit(result.status ?? 1);
