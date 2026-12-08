#!/usr/bin/env node

import { spawn } from "node:child_process";
import {
  cacheBinaryPath,
  detectTarget,
  downloadBinary,
  readPackageVersion,
  resolveBinary,
} from "../lib/platform.js";

async function ensureBinary() {
  const existing = resolveBinary();
  if (existing) {
    return existing;
  }
  if (process.env.MCPFS_SKIP_DOWNLOAD === "1") {
    throw new Error(
      "mcpfs binary not found and MCPFS_SKIP_DOWNLOAD=1 is set. Set MCPFS_BINARY or build from source with `cd mount && cargo gc build --release`.",
    );
  }
  const target = detectTarget();
  const version = readPackageVersion();
  const destPath = cacheBinaryPath({ version, target });
  return downloadBinary({ version, target, destPath });
}

async function main() {
  const binPath = await ensureBinary();
  const child = spawn(binPath, process.argv.slice(2), { stdio: "inherit" });

  const forwardSignal = (sig) => {
    if (!child.killed) {
      child.kill(sig);
    }
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => forwardSignal(sig));
  }

  child.on("error", (err) => {
    console.error(`mcpfs: failed to start ${binPath}: ${err.message}`);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error(`mcpfs: ${err.message}`);
  process.exit(1);
});
