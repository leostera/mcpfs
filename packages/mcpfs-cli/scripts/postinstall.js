import {
  cacheBinaryPath,
  detectTarget,
  downloadBinary,
  readPackageVersion,
  resolveBinary,
} from "../lib/platform.js";

async function tryInstallBinary(target) {
  const version = readPackageVersion();
  const destPath = cacheBinaryPath({ version, target });
  try {
    const installedPath = await downloadBinary({ version, target, destPath });
    return { ok: true, path: installedPath, reason: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, path: null, reason: message };
  }
}

export function printSetupGuidance(platform) {
  console.log("");
  console.log("mcpfs is ready. Next steps:");
  if (platform === "darwin") {
    console.log("  1. mcpfs setup                   # prepare /Volumes/mcpfs & LaunchAgent");
    console.log("  2. mcpfs login <worker-url>      # authenticate (Keychain) & start mcpfsd");
  } else {
    console.log("  1. mcpfs login <worker-url>      # authenticate & start mcpfsd");
  }
  console.log("  3. mcpfs add <name> <mcp-url>    # register an upstream MCP server");
}

async function main() {
  const target = detectTarget();
  const existing = resolveBinary();
  if (!existing && process.env.MCPFS_SKIP_DOWNLOAD !== "1") {
    const outcome = await tryInstallBinary(target);
    if (outcome.ok) {
      console.log(`mcpfs-cli: installed ${target.assetName} -> ${outcome.path}`);
    } else {
      console.warn(
        `mcpfs-cli: skipped prebuilt download (${outcome.reason}). Build locally with \`cd mount && cargo gc build --release\` or set MCPFS_BINARY.`,
      );
    }
  }
  printSetupGuidance(target.platform);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.warn(`mcpfs-cli setup notice: ${message}`);
});
