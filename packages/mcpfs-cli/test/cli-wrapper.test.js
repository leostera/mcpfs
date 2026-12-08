import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  cacheBinaryPath,
  detectTarget,
  downloadBinary,
  packageRootDir,
  resolveBinary,
} from "../lib/platform.js";

test("detectTarget maps supported darwin/linux arm64/x64 targets and rejects unsupported ones", () => {
  assert.deepEqual(detectTarget("darwin", "arm64"), {
    platform: "darwin",
    arch: "arm64",
    key: "darwin-arm64",
    assetName: "mcpfs-darwin-arm64",
  });
  assert.deepEqual(detectTarget("linux", "x64"), {
    platform: "linux",
    arch: "x64",
    key: "linux-x64",
    assetName: "mcpfs-linux-x64",
  });
  assert.throws(() => detectTarget("win32", "x64"), /Unsupported platform/);
  assert.throws(() => detectTarget("linux", "ia32"), /Unsupported platform/);
});

test("resolveBinary honors MCPFS_BINARY and vendor precedence", () => {
  const tmp = mkdtempSync(join(tmpdir(), "mcpfs-cli-test-"));
  try {
    const pkgDir = join(tmp, "pkg");
    const homeDir = join(tmp, "home");
    mkdirSync(join(pkgDir, "vendor"), { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ version: "0.2.0" }));

    const target = detectTarget("darwin", "arm64");
    const vendorBin = join(pkgDir, "vendor", target.assetName);
    const explicitBin = join(tmp, "custom-mcpfs");
    writeFileSync(vendorBin, "#!/bin/sh\nexit 0\n");
    writeFileSync(explicitBin, "#!/bin/sh\nexit 0\n");

    assert.equal(
      resolveBinary({
        env: { MCPFS_BINARY: explicitBin },
        packageRoot: pkgDir,
        homeDir,
        platform: "darwin",
        arch: "arm64",
      }),
      explicitBin,
    );

    assert.equal(
      resolveBinary({
        env: {},
        packageRoot: pkgDir,
        homeDir,
        platform: "darwin",
        arch: "arm64",
      }),
      vendorBin,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("downloadBinary fetches artifact over HTTP and makes it executable", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "mcpfs-dl-test-"));
  const server = http.createServer((req, res) => {
    if (req.url === "/v0.2.0/mcpfs-darwin-arm64") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end("#!/bin/sh\necho downloaded-ok\n");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const target = detectTarget("darwin", "arm64");
    const dest = cacheBinaryPath({ version: "0.2.0", target, homeDir: tmp });
    const installed = await downloadBinary({
      version: "0.2.0",
      target,
      destPath: dest,
      baseUrl: `http://127.0.0.1:${port}`,
    });
    assert.equal(installed, dest);
    assert.ok(existsSync(dest));
    const out = execFileSync(dest, [], { encoding: "utf8" });
    assert.equal(out.trim(), "downloaded-ok");
  } finally {
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bin/mcpfs.js forwards arguments and exit code to resolved binary", () => {
  const tmp = mkdtempSync(join(tmpdir(), "mcpfs-bin-test-"));
  try {
    const fakeBin = join(tmp, "fake-mcpfs");
    writeFileSync(fakeBin, "#!/bin/sh\necho \"ARGS:$*\"\n");
    chmodSync(fakeBin, 0o755);

    const wrapper = join(packageRootDir(), "bin", "mcpfs.js");
    const out = execFileSync(process.execPath, [wrapper, "status", "--flag"], {
      env: { ...process.env, MCPFS_BINARY: fakeBin },
      encoding: "utf8",
    });
    assert.equal(out.trim(), "ARGS:status --flag");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
