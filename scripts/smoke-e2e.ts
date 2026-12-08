import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 8791;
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

function waitForExit(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const forceKill = () => {
      child.kill("SIGKILL");
      resolve();
    };
    child.once("exit", () => resolve());
    setTimeout(forceKill, timeoutMs);
  });
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g");

function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "");
}

async function startDevServer(persistDir: string): Promise<{ stop: () => Promise<void>; getLogs: () => string }> {
  const child = spawn(
    "pnpm",
    ["exec", "cf", "dev", "--", "--port", String(PORT), "--host", "127.0.0.1", "--strictPort"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", NO_COLOR: "1", MCPFS_PERSIST_TO: persistDir },
    },
  );

  const logs: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for cf dev.\nLogs:\n${logs.join("")}`));
    }, 30_000);

    const onChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      logs.push(text);
      if (stripAnsi(logs.join("")).includes(`http://127.0.0.1:${PORT}`)) {
        clearTimeout(timer);
        resolve();
      }
    };

    child.stdout.on("data", onChunk);
    child.stderr.on("data", onChunk);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`cf dev exited early (${code}).\nLogs:\n${logs.join("")}`));
    });
  });

  return {
    getLogs: () => logs.join(""),
    stop: async () => {
      child.kill("SIGTERM");
      await waitForExit(child, 5_000);
    },
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function jsonFetch(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const headers = new Headers(init?.headers);
  headers.set("Connection", "close");
  const res = await fetch(`${BASE_URL}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${path}: ${text}`);
  }
  const parsed: unknown = JSON.parse(text);
  if (!isObj(parsed)) {
    throw new Error(`Expected JSON object from ${path}`);
  }
  return parsed;
}

function parseSyncResponse(raw: Record<string, unknown>) {
  assert.equal(typeof raw.repo, "string");
  assert.equal(typeof raw.remote, "string");
  assert.equal(typeof raw.commit, "string");
  assert.equal(typeof raw.changed, "boolean");
  assert.equal(typeof raw.cloneToken, "string");
  assert.equal(typeof raw.gatewayToken, "string");
  assert.ok(isObj(raw.summary));
  return {
    repo: String(raw.repo),
    remote: String(raw.remote),
    commit: String(raw.commit),
    changed: Boolean(raw.changed),
    cloneToken: String(raw.cloneToken),
    gatewayToken: String(raw.gatewayToken),
    summary: {
      servers: Number(raw.summary.servers),
      tools: Number(raw.summary.tools),
      staticResources: Number(raw.summary.staticResources),
      dynamicResources: Number(raw.summary.dynamicResources),
      resourceTemplates: Number(raw.summary.resourceTemplates),
      skills: Number(raw.summary.skills),
      files: Number(raw.summary.files),
    },
  };
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "mcpfs-artifacts-e2e-"));
  const cloneDir = join(workDir, "team-demo");
  const server = await startDevServer(join(workDir, "cf-state"));

  try {
    console.log("1) Configuring multi-server bundle (local authenticated fixture + live Cloudflare Docs MCP)...");
    const cfDocsUrl = process.env.CFDOCS_MCP_URL ?? ["https:/", "docs.mcp.cloudflare.com", "mcp"].join("/");
    const configureRes = await jsonFetch(
      "/api/bundles/team-demo",
      {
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
      },
    );
    assert.equal(configureRes.bundle, "team-demo");
    assert.ok(Array.isArray(configureRes.servers) && isObj(configureRes.servers[0]));
    assert.equal(configureRes.servers[0].hasHeaders, true);
    assert.equal(JSON.stringify(configureRes).includes(FIXTURE_SECRET), false, "Secret leaked in configure response");

    console.log("2) Syncing MCP catalogs -> Cloudflare Artifacts repo...");
    const sync1 = parseSyncResponse(await jsonFetch("/api/bundles/team-demo/sync", { method: "POST" }));
    console.log("   Synced:", {
      repo: sync1.repo,
      remote: sync1.remote,
      commit: sync1.commit.slice(0, 12),
      changed: sync1.changed,
      summary: sync1.summary,
    });
    assert.equal(sync1.changed, true);
    assert.equal(sync1.summary.servers, 2);
    assert.ok(sync1.summary.tools >= 3, "Expected fixture + cfdocs tools");
    assert.equal(sync1.summary.skills, 1);

    console.log("3) Cloning Artifacts repo with plain git...");
    const authRemote = sync1.remote.replace(/^http:\/\//, `http://x:${sync1.cloneToken}@`);
    runCmd("git", ["clone", authRemote, cloneDir]);

    // Invariant: zero secrets in Git repo
    const grepCheck = (() => {
      try {
        return runCmd("git", ["grep", FIXTURE_SECRET], { cwd: cloneDir });
      } catch {
        return "";
      }
    })();
    assert.equal(grepCheck, "", "Upstream secret must NEVER appear in Artifacts repo");

    // Invariant: executable bits preserved in Git checkout
    assert.ok((statSync(join(cloneDir, "tools/echo")).mode & 0o111) !== 0, "tools/echo must be executable");
    assert.ok(
      (statSync(join(cloneDir, "resources/records/status")).mode & 0o111) !== 0,
      "dynamic sentinel resources/records/status must be executable",
    );
    assert.ok(
      (statSync(join(cloneDir, "resources/records/team/:id")).mode & 0o111) !== 0,
      "template sentinel resources/records/team/:id must be executable",
    );
    assert.equal(
      statSync(join(cloneDir, "resources/docs/welcome")).mode & 0o111,
      0,
      "static resource resources/docs/welcome must NOT be executable",
    );
    assert.equal(
      statSync(join(cloneDir, "skills/incident-triage/SKILL.md")).mode & 0o111,
      0,
      "skill file must NOT be executable",
    );

    console.log("4) Testing offline discovery (./search, cat, --help) with NO token...");
    const searchTools = runCmd("./search", ["--tools", "cloudflare"], { cwd: cloneDir });
    assert.ok(searchTools.includes("tools/search_cloudflare_documentation"), `Unexpected search output: ${searchTools}`);
    const searchSkills = runCmd("./search", ["--skills", "triage"], { cwd: cloneDir });
    assert.equal(searchSkills.trim(), "skills/incident-triage/SKILL.md");

    const welcomeContent = readFileSync(join(cloneDir, "resources/docs/welcome"), "utf8");
    assert.ok(welcomeContent.includes("snapshotted statically into Git"));

    const helpOut = runCmd("./tools/add_numbers", ["--help"], { cwd: cloneDir, env: { MCPFS_TOKEN: "" } });
    assert.ok(helpOut.includes("Add two numbers"));
    assert.ok(helpOut.includes('"a"'));

    console.log("5) Testing unauthorized call fails cleanly...");
    let unauthFailed = false;
    try {
      runCmd("./tools/echo", ["--message", "nope"], { cwd: cloneDir, env: { MCPFS_TOKEN: "bad-token" } });
    } catch {
      unauthFailed = true;
    }
    assert.equal(unauthFailed, true, "Call with bad gateway token must fail");

    console.log("6) Testing live tool execution & dynamic resource sentinels via Cloudflare Gateway...");
    const gwEnv = { MCPFS_TOKEN: sync1.gatewayToken };

    const sumJson = JSON.parse(
      runCmd("./tools/add_numbers", ["--a", "19", "--b", "23", "--pretty"], { cwd: cloneDir, env: gwEnv }),
    );
    assert.deepEqual(sumJson, { a: 19, b: 23, sum: 42 });

    const stdinEcho = runCmd("./tools/echo", [], {
      cwd: cloneDir,
      env: gwEnv,
      input: '{"message":"hello from stdin"}\n',
    });
    assert.equal(stdinEcho.trim(), "fixture(v1): hello from stdin");

    // Dynamic concrete resource sentinel returns fresh live state on every invocation
    const status1 = JSON.parse(runCmd("./resources/records/status", [], { cwd: cloneDir, env: gwEnv }));
    const status2 = JSON.parse(runCmd("./resources/records/status", [], { cwd: cloneDir, env: gwEnv }));
    assert.equal(status2.ticks, status1.ticks + 1, "Dynamic resource sentinel must fetch fresh live data");
    console.log(`   Live status sentinel ticks: ${status1.ticks} -> ${status2.ticks}`);

    // Dynamic resource template sentinel expands {id} and fetches live team record
    const team42 = JSON.parse(
      runCmd("./resources/records/team/:id", ["--id", "42"], { cwd: cloneDir, env: gwEnv }),
    );
    assert.equal(team42.name, "Artifacts Core");
    console.log(`   Live template sentinel (--id 42): ${team42.name} (${team42.oncall})`);

    // Live public Cloudflare Docs MCP tool call routed through our Gateway!
    const cfSearchOut = runCmd(
      "./tools/search_cloudflare_documentation",
      ["--query", "Cloudflare Artifacts Workers binding"],
      { cwd: cloneDir, env: gwEnv },
    );
    assert.ok(cfSearchOut.toLowerCase().includes("artifacts"), "Expected live Cloudflare Docs results");
    console.log(`   Live cfdocs MCP call returned ${cfSearchOut.length} chars of docs!`);

    console.log("7) Testing idempotent sync + Git diff on upstream schema change (v1 -> v2)...");
    const syncIdempotent = parseSyncResponse(await jsonFetch("/api/bundles/team-demo/sync", { method: "POST" }));
    assert.equal(syncIdempotent.changed, false, "Re-sync with no upstream changes should not create a new commit");
    assert.equal(syncIdempotent.commit, sync1.commit);

    // Upgrade fixture upstream to v2 (adds `uppercase` boolean option to `echo`)
    await jsonFetch("/api/bundles/team-demo", {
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

    const sync2 = parseSyncResponse(await jsonFetch("/api/bundles/team-demo/sync", { method: "POST" }));
    assert.equal(sync2.changed, true);
    assert.notEqual(sync2.commit, sync1.commit);

    runCmd("git", ["pull", "--ff-only"], { cwd: cloneDir });
    const schemaDiff = runCmd("git", ["diff", "HEAD~1", "--", "tools/echo"], { cwd: cloneDir });
    assert.ok(schemaDiff.includes("uppercase"), `Expected schema diff to show uppercase flag:\n${schemaDiff}`);
    console.log("   git diff HEAD~1 -- tools/echo:\n" + schemaDiff.trim().split("\n").map((l) => "     " + l).join("\n"));

    const echoV2 = runCmd("./tools/echo", ["--message", "artifacts rocks", "--uppercase", "true"], {
      cwd: cloneDir,
      env: { MCPFS_TOKEN: sync2.gatewayToken },
    });
    assert.equal(echoV2.trim(), "fixture(v2): ARTIFACTS ROCKS");

    console.log("\nALL E2E CHECKS PASSED!");
  } catch (err) {
    console.error("--- cf dev logs ---\n" + server.getLogs());
    throw err;
  } finally {
    await server.stop();
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
