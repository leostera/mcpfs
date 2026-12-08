"use strict";
// Atomically replace the Node launcher (bin/mcpfs.js) with the verified native
// Rust binary so every subsequent invocation starts natively with zero Node
// overhead. Nothing is downloaded.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { binaryPath } = require("./platform.js");

const launcher = path.join(__dirname, "..", "bin", "mcpfs.js");

function optimize() {
  if (process.platform === "win32") return false;
  const binary = binaryPath();
  fs.chmodSync(binary, 0o755);
  const { version } = require("../package.json");
  const reported = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
  if (reported !== `mcpfs ${version}`) {
    throw new Error(`${binary} reports "${reported}", expected mcpfs ${version}`);
  }
  const temporary = `${launcher}.${process.pid}.tmp`;
  try {
    // Copy rather than hardlink so package managers sharing files across
    // projects never observe mutations in another project's bin entry.
    fs.copyFileSync(binary, temporary);
    fs.chmodSync(temporary, 0o755);
    // Atomic rename replaces the directory entry; concurrent runs each rename
    // a complete copy and never mutate the running launcher inode in place.
    fs.renameSync(temporary, launcher);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return true;
}

function tryOptimize() {
  try {
    return { ok: true, optimized: optimize(), reason: null };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, optimized: false, reason };
  }
}

module.exports = { optimize, tryOptimize };
