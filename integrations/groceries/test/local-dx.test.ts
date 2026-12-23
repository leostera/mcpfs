import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { LOCAL_HOST, LOCAL_PORT, localServerError, readLocalConfig } from "../src/local-config.ts";
import { ConfigSchema } from "../src/provider.ts";
import { runSelfTest } from "../src/selftest.ts";

const exec = promisify(execFile);
const cwd = fileURLToPath(new URL("..", import.meta.url));
const identity = { GROCERY_APP_NAME: "offline-dx-test", GROCERY_CONTACT: "https://example.invalid/support" };
async function local(args: string[], env = identity) {
  try {
    const result = await exec(process.execPath, ["src/local.ts", ...args], {
      cwd, env: { ...process.env, ...env }, timeout: 10_000,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || !("stdout" in error) || !("stderr" in error)) throw error;
    return { code: error.code, stdout: String(error.stdout), stderr: String(error.stderr) };
  }
}

describe("local identity diagnostics", () => {
  it.each([
    ["valid-app_1.0", "contact@example.invalid"],
    ["a", "https://example.invalid/help"],
    ["", ""],
    ["not an app", "https://example.invalid/help"],
    ["a".repeat(65), "https://example.invalid/help"],
    ["valid", "https://user:secret@example.invalid/help"],
    ["valid", "https://example.invalid/help?token=secret"],
    ["valid", "https://example.invalid/help#secret"],
    ["valid", "http://example.invalid/help"],
    ["valid", "https://example.invalid/(secret)"],
    ["valid", "https://example.invalid/" + "x".repeat(200)],
  ])("uses the provider parser exactly (%s)", (appName, contact) => {
    const result = readLocalConfig({ GROCERY_APP_NAME: appName, GROCERY_CONTACT: contact });
    expect(result.ok).toBe(ConfigSchema.safeParse({ appName, contact }).success);
    if (result.ok) expect(result.config).toEqual({ appName, contact });
    else {
      expect(result.diagnostics.length).toBeGreaterThan(0);
      expect(result.diagnostics.join(" ")).not.toContain("secret");
    }
  });

  it("names both missing fields, without reading unrelated environment values", () => {
    const result = readLocalConfig({ UNRELATED: "private-value" });
    expect(result).toMatchObject({ ok: false, diagnostics: [expect.stringContaining("GROCERY_APP_NAME"), expect.stringContaining("GROCERY_CONTACT")] });
    expect(JSON.stringify(result)).not.toContain("private-value");
  });

  it("does not include arbitrary socket error details", () => {
    expect(localServerError({ code: "EADDRINUSE", message: "private-value" })).toContain("already in use");
    expect(localServerError(new Error("private-value"))).not.toContain("private-value");
    expect(localServerError(null)).toContain("npm run doctor");
  });
});

describe("runnable local commands", () => {
  it("doctor checks configuration format and exits without serving", async () => {
    const result = await local(["--doctor"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("http://127.0.0.1:8796/mcp");
    expect(result.stdout).toContain("upstream availability are not verified");
    expect(result.stdout).not.toContain(identity.GROCERY_CONTACT);
    expect(result.stdout).not.toContain(identity.GROCERY_APP_NAME);
  });

  it.each([[[]], [["--doctor"]]])("rejects invalid identity before starting with args %j", async (args) => {
    const result = await local(args, { GROCERY_APP_NAME: "private app name", GROCERY_CONTACT: "https://user:private-password@example.invalid/?private-query" });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("GROCERY_APP_NAME");
    expect(result.stderr).toContain("GROCERY_CONTACT");
    expect(result.stderr).toContain("No listener or provider request was started");
    expect(result.stderr).not.toMatch(/private|ZodError|at file:/);
  });

  it("help needs no identity and unsupported options never start the server", async () => {
    const env = { GROCERY_APP_NAME: "", GROCERY_CONTACT: "" };
    expect(await local(["--help"], env)).toMatchObject({ code: 0, stderr: "", stdout: expect.stringContaining("npm run selftest") });
    expect(await local(["--host=0.0.0.0"], env)).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("Usage:") });
    expect(await local(["--doctor", "--help"], env)).toMatchObject({ code: 1 });
  });

  it("runs the self-test entry point even with invalid environment identity", async () => {
    const result = await exec(process.execPath, ["scripts/selftest.ts"], {
      cwd, env: { ...process.env, GROCERY_APP_NAME: "invalid identity", GROCERY_CONTACT: "invalid contact" }, timeout: 10_000,
    });
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("PASS offline self-test");
    expect(result.stdout).not.toMatch(/invalid identity|invalid contact/);
  });

  it("reports an occupied fixed port without stopping the listener or falling back", async () => {
    const listener = createServer();
    let ownsListener = false;
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once("error", (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE" ? resolve() : reject(error));
        listener.listen(LOCAL_PORT, LOCAL_HOST, () => { ownsListener = true; resolve(); });
      });
      const result = await local([]);
      expect(result).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("already in use") });
      expect(result.stderr).toContain("no alternate port was opened");
      expect(result.stderr).not.toMatch(/at file:|Error:/);
      if (ownsListener) expect(listener.listening).toBe(true);
      // Doctor works even when the fixed port is occupied; it does not pretend to test binding.
      expect((await local(["--doctor"])).code).toBe(0);
    } finally {
      if (ownsListener) await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    }
  });
});

it("self-tests the SDK and all tools without environment identity or external fetch", async () => {
  const externalFetch = vi.fn(() => { throw new Error("External fetch must never be used"); });
  vi.stubGlobal("fetch", externalFetch);
  const lines: string[] = [];
  try {
    await runSelfTest((line) => lines.push(line));
    expect(externalFetch).not.toHaveBeenCalled();
    expect(lines.filter((line) => line.startsWith("OK "))).toHaveLength(5);
    expect(lines.at(-1)).toContain("PASS offline self-test");
    expect(lines.join("\n")).not.toMatch(/excluded-owner|excluded-image/);
  } finally { vi.unstubAllGlobals(); }
});
