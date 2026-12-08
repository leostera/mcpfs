"use strict";
// The package carries one prebuilt binary per supported platform under
// binaries/<platform>/mcpfs — nothing is downloaded on npm install.
const fs = require("node:fs");
const path = require("node:path");

const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];

function binaryPath(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  if (!platforms.includes(key)) {
    throw new Error(
      `mcpfs-cli has no prebuilt binary for ${key}. ` +
        "Build from source instead: cd mount && cargo build --release --locked",
    );
  }
  const binary = path.join(__dirname, "..", "binaries", key, "mcpfs");
  if (!fs.existsSync(binary)) {
    throw new Error(`${binary} is missing; reinstall mcpfs-cli`);
  }
  return binary;
}

module.exports = { binaryPath, platforms };
