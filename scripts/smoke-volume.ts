import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 8792;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const FIXTURE_SECRET = "fixture-upstream-secret-do-not-leak";

function runCmd(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; input?: string } = {},
): string {
  return execFileSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    input: opts.input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g");

function waitForOutput(child: ChildProcess, pattern: RegExp, label: string, timeoutMs = 30_000): Promise<string> {
  const logs: string[] = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${label}.\nLogs:\n${logs.join("")}`));
    }, timeoutMs);

    const onChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      logs.push(text);
      const cleaned = logs.join("").replace(ANSI_ESCAPE_RE, "");
      if (pattern.test(cleaned)) {
        cleanup();
        resolve(cleaned);
      }
    };

    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`${label} exited early (${code}).\nLogs:\n${logs.join("")}`));
    };

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onChunk);
      child.stderr?.off("data", onChunk);
      child.off("exit", onExit);
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.on("exit", onExit);
  });
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 5_000);
  });
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function jsonFetch(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const headers = new Headers(init?.headers);
  headers.set("Connection", "close");
  const res = await fetch(`${BASE_URL}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${path}: ${text}`);
  const parsed: unknown = JSON.parse(text);
  if (!isObj(parsed)) throw new Error(`Expected JSON object from ${path}`);
  return parsed;
}

function parseSyncResponse(raw: Record<string, unknown>) {
  return {
    repo: String(raw.repo),
    remote: String(raw.remote),
    commit: String(raw.commit),
    changed: Boolean(raw.changed),
    cloneToken: String(raw.cloneToken),
    gatewayToken: String(raw.gatewayToken),
  };
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "mcpfs-vol-"));
  const mountDir = join(workDir, "team-demo");

  const devServer = spawn(
    "pnpm",
    ["exec", "cf", "dev", "--", "--port", String(PORT), "--host", "127.0.0.1", "--strictPort"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", NO_COLOR: "1", MCPFS_PERSIST_TO: join(workDir, "cf-state") },
    },
  );
  let mounter: ChildProcess | null = null;

  try {
    await waitForOutput(devServer, new RegExp(`http://127\\.0\\.0\\.1:${PORT}`), "cf dev");

    console.log("1) Configuring & syncing bundle (v1) into local Cloudflare Artifacts...");
    const cfDocsUrl = process.env.CFDOCS_MCP_URL ?? ["https:/", "docs.mcp.cloudflare.com", "mcp"].join("/");
    await jsonFetch("/api/bundles/vol-demo", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        servers: [
          {
            name: "demo",
            url: `${BASE_URL}/_fixture/mcp?auth=required&v=1`,
            headers: { Authorization: `Bearer ${FIXTURE_SECRET}` },
            resourceMode: "dynamic",
            staticResources: ["docs://welcome"],
          },
          {
            name: "cfdocs",
            url: cfDocsUrl,
          },
        ],
      }),
    });
    const sync1 = parseSyncResponse(await jsonFetch("/api/bundles/vol-demo/sync", { method: "POST" }));

    console.log("2) Mounting Artifacts repo natively on macOS as a loopback NFSv3 volume (no sudo, no macFUSE)...");
    mounter = spawn(
      "./bin/mcpfs-mount",
      [
        "--remote",
        sync1.remote,
        "--clone-token",
        sync1.cloneToken,
        "--gateway-token",
        sync1.gatewayToken,
        "--mount",
        mountDir,
        "--ttl",
        "2s",
        "--refresh",
        "0",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const readyLine = await waitForOutput(mounter, /READY mount=/, "mcpfs-mount");
    console.log("   " + readyLine.trim());

    // Verify macOS sees it as a real mounted NFS volume
    const mountTable = runCmd("mount", []);
    assert.ok(mountTable.includes("team-demo"), "Expected mountDir in macOS mount table");

    console.log("3) Reading static Git files & skills directly from mounted volume...");
    const skillMd = readFileSync(join(mountDir, "skills/incident-triage/SKILL.md"), "utf8");
    assert.ok(skillMd.includes("# Incident Triage Skill"));
    const welcomeMd = readFileSync(join(mountDir, "resources/docs/welcome"), "utf8");
    assert.ok(welcomeMd.includes("snapshotted statically into Git"));

    console.log("4) Testing LIVE sentinel hydration via plain cat on macOS volume...");
    const statusJson = JSON.parse(readFileSync(join(mountDir, "resources/records/status"), "utf8"));
    assert.equal(statusJson.status, "ok");
    assert.equal(statusJson.version, "1");
    console.log(`   cat resources/records/status -> ticks=${statusJson.ticks}, status=${statusJson.status}`);

    console.log("5) Testing LIVE URI-template path hydration via plain cat (resources/records/team/42 & /7)...");
    const team42 = JSON.parse(readFileSync(join(mountDir, "resources/records/team/42"), "utf8"));
    const team7 = JSON.parse(readFileSync(join(mountDir, "resources/records/team/7"), "utf8"));
    assert.equal(team42.name, "Artifacts Core");
    assert.equal(team7.name, "Workers Runtime");
    console.log(`   cat resources/records/team/42 -> ${team42.name} (${team42.oncall})`);
    console.log(`   cat resources/records/team/7  -> ${team7.name} (${team7.oncall})`);

    console.log("6) Executing ./search and ./tools/* directly from the mounted macOS volume...");
    const gwEnv = { MCPFS_TOKEN: sync1.gatewayToken };
    const searchOut = runCmd(join(mountDir, "search"), ["--tools", "cloudflare"]);
    assert.ok(searchOut.includes("tools/search_cloudflare_documentation"));

    const sumOut = JSON.parse(
      runCmd(join(mountDir, "tools/add_numbers"), ["--a", "19", "--b", "23"], { env: gwEnv }),
    );
    assert.deepEqual(sumOut, { a: 19, b: 23, sum: 42 });

    const cfOut = runCmd(
      join(mountDir, "tools/search_cloudflare_documentation"),
      ["--query", "ArtifactFS"],
      { env: gwEnv },
    );
    assert.ok(cfOut.toLowerCase().includes("artifactfs"));
    console.log(`   ./tools/search_cloudflare_documentation -> ${cfOut.length} chars`);

    console.log("7) Testing live Artifacts commit refresh (v1 -> v2) on the mounted volume...");
    await jsonFetch("/api/bundles/vol-demo", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        servers: [
          {
            name: "demo",
            url: `${BASE_URL}/_fixture/mcp?auth=required&v=2`,
            headers: { Authorization: `Bearer ${FIXTURE_SECRET}` },
            resourceMode: "dynamic",
            staticResources: ["docs://welcome"],
          },
          {
            name: "cfdocs",
            url: cfDocsUrl,
          },
        ],
      }),
    });
    const sync2 = parseSyncResponse(await jsonFetch("/api/bundles/vol-demo/sync", { method: "POST" }));
    assert.equal(sync2.changed, true);

    const refreshPromise = waitForOutput(mounter, /REFRESHED head=/, "SIGHUP refresh", 15_000);
    mounter.kill("SIGHUP");
    const refreshLine = await refreshPromise;
    console.log("   " + refreshLine.trim());

    const echoScriptV2 = readFileSync(join(mountDir, "tools/echo"), "utf8");
    assert.ok(echoScriptV2.includes("uppercase"), "Expected mounted tools/echo to update live to v2");
    const echoOut = runCmd(
      join(mountDir, "tools/echo"),
      ["--message", "native macos volume", "--uppercase", "true"],
      { env: { MCPFS_TOKEN: sync2.gatewayToken } },
    );
    assert.equal(echoOut.trim(), "fixture(v2): NATIVE MACOS VOLUME");
    console.log(`   ./tools/echo (v2) -> ${echoOut.trim()}`);

    console.log("\nALL NATIVE MACOS VOLUME CHECKS PASSED!");
  } finally {
    if (mounter) await stopProcess(mounter);
    await stopProcess(devServer);
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
