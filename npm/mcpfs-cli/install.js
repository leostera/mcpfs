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
if (process.platform === "darwin") {
  process.stdout.write("mcpfs-cli: next steps — run `mcpfs setup` then `mcpfs login <worker-url>`.\n");
} else {
  process.stdout.write("mcpfs-cli: next steps — run `mcpfs login <worker-url>` to mount your MCP servers.\n");
}
