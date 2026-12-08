import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SUPPORTED_PLATFORMS = new Set(["darwin", "linux"]);
const SUPPORTED_ARCHES = new Set(["arm64", "x64"]);

export function packageRootDir() {
  return join(dirname(fileURLToPath(import.meta.url)), "..");
}

function readPackageManifest(packageRoot = packageRootDir()) {
  return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
}

export function readPackageVersion(packageRoot = packageRootDir()) {
  return String(readPackageManifest(packageRoot).version);
}

export function defaultDownloadBaseUrl(packageRoot = packageRootDir()) {
  const pkg = readPackageManifest(packageRoot);
  const repoUrl = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url ?? "";
  const normalized = String(repoUrl).replace(/\.git$/, "").replace(/\/+$/, "");
  if (!normalized) {
    throw new Error("Missing repository.url in package.json and MCPFS_DOWNLOAD_BASE_URL is unset");
  }
  return `${normalized}/releases/download`;
}

export function detectTarget(platform = process.platform, arch = process.arch) {
  if (!SUPPORTED_PLATFORMS.has(platform) || !SUPPORTED_ARCHES.has(arch)) {
    throw new Error(
      `Unsupported platform ${platform}/${arch}. mcpfs supports macOS and Linux on arm64 and x64.`,
    );
  }
  const key = `${platform}-${arch}`;
  return {
    platform,
    arch,
    key,
    assetName: `mcpfs-${key}`,
  };
}

export function cacheBinaryPath({
  version,
  target,
  homeDir = homedir(),
}) {
  return join(homeDir, ".cache", "mcpfs", "bin", `mcpfs-${version}-${target.key}`);
}

export function resolveBinary({
  env = process.env,
  packageRoot = packageRootDir(),
  homeDir = homedir(),
  platform = process.platform,
  arch = process.arch,
} = {}) {
  if (env.MCPFS_BINARY && existsSync(env.MCPFS_BINARY)) {
    return env.MCPFS_BINARY;
  }

  const target = detectTarget(platform, arch);
  const version = readPackageVersion(packageRoot);

  const candidates = [
    join(packageRoot, "vendor", target.assetName),
    cacheBinaryPath({ version, target, homeDir }),
    join(packageRoot, "..", "..", "bin", "mcpfs"),
    join(homeDir, ".local", "bin", "mcpfs"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function downloadBinary({
  version = readPackageVersion(),
  target = detectTarget(),
  destPath,
  baseUrl = process.env.MCPFS_DOWNLOAD_BASE_URL ?? defaultDownloadBaseUrl(),
  fetchImpl = globalThis.fetch,
}) {
  const url = `${baseUrl.replace(/\/+$/, "")}/v${version}/${target.assetName}`;
  const res = await fetchImpl(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0) {
    throw new Error(`Downloaded binary from ${url} was empty`);
  }

  mkdirSync(dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, bytes);
  chmodSync(tmpPath, 0o755);
  renameSync(tmpPath, destPath);
  return destPath;
}
