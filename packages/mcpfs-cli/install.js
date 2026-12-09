"use strict";
// Install the native Rust binary as the `mcpfs` command. If this fails, or
// install scripts are disabled, bin/mcpfs.js performs the same atomic swap on
// its first run, so installation never fails because of this step.
const { tryOptimize } = require("./lib/optimize.js");

const outcome = tryOptimize();
if (!outcome.ok) {
  process.stderr.write(`mcpfs-cli: using the Node launcher for now (${outcome.reason})\n`);
}

// npm hides install script output unless --foreground-scripts; the package
// README repeats these setup steps for everyone else.
process.stdout.write(
  "mcpfs-cli: get started — run `npx mcpfs-cli setup` (or `mcpfs setup`). Self-hosting? Use `mcpfs login <url>`.\n",
);
