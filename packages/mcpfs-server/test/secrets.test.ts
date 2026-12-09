import { describe, expect, it } from "vitest";
import { McpRpcError } from "../src/mcp-client";
import {
  assertNoSecretsInProjectedFiles,
  base64Encode,
  base64UrlEncode,
  collectRedactionPatterns,
  computeUserSlug,
  decryptHeaders,
  encryptHeaders,
  generateDeviceToken,
  parseDeviceToken,
  REDACTION_PLACEHOLDER,
  redactError,
  redactString,
  redactUnknown,
  resolveMasterKeyMaterial,
} from "../src/secrets";
import { HttpError, isRecord } from "../src/types";

const encoder = new TextEncoder();

describe("AES-256-GCM envelope encryption", () => {
  const masterKey = "super-strong-master-key-for-testing-only-32bytes";

  it("roundtrips upstream headers with unique IVs/DEKs per encryption", async () => {
    const headers = {
      Authorization: "Bearer sk_live_very_secret_token_value_12345",
      "X-Tenant": "acme",
    };

    const enc1 = await encryptHeaders({
      headers,
      accountId: "leo@example.com",
      serverName: "linear",
      masterKeyMaterial: masterKey,
    });
    const enc2 = await encryptHeaders({
      headers,
      accountId: "leo@example.com",
      serverName: "linear",
      masterKeyMaterial: masterKey,
    });

    expect(enc1).not.toBe(enc2);
    expect(enc1).not.toContain("sk_live_very_secret_token_value_12345");

    const dec1 = await decryptHeaders({
      envelopeJson: enc1,
      accountId: "leo@example.com",
      serverName: "linear",
      masterKeyMaterial: masterKey,
    });
    const dec2 = await decryptHeaders({
      envelopeJson: enc2,
      accountId: "leo@example.com",
      serverName: "linear",
      masterKeyMaterial: masterKey,
    });
    expect(dec1).toEqual(headers);
    expect(dec2).toEqual(headers);
  });

  it("rejects decryption on wrong accountId, wrong serverName, wrong master key, or tampering", async () => {
    const enc = await encryptHeaders({
      headers: { Authorization: "Bearer my-secret-header-value-abcdef" },
      accountId: "alice@example.com",
      serverName: "github",
      masterKeyMaterial: masterKey,
    });

    await expect(
      decryptHeaders({
        envelopeJson: enc,
        accountId: "bob@example.com",
        serverName: "github",
        masterKeyMaterial: masterKey,
      }),
    ).rejects.toThrow(HttpError);

    await expect(
      decryptHeaders({
        envelopeJson: enc,
        accountId: "alice@example.com",
        serverName: "linear",
        masterKeyMaterial: masterKey,
      }),
    ).rejects.toThrow(HttpError);

    await expect(
      decryptHeaders({
        envelopeJson: enc,
        accountId: "alice@example.com",
        serverName: "github",
        masterKeyMaterial: "different-master-key-material-here",
      }),
    ).rejects.toThrow(HttpError);

    const parsed: unknown = JSON.parse(enc);
    if (!isRecord(parsed)) throw new Error("expected object envelope");
    parsed.ct = "AAAA" + String(parsed.ct).slice(4);
    await expect(
      decryptHeaders({
        envelopeJson: JSON.stringify(parsed),
        accountId: "alice@example.com",
        serverName: "github",
        masterKeyMaterial: masterKey,
      }),
    ).rejects.toThrow(HttpError);
  });

  it("uses loopback fallback on localhost and fails closed (503) on non-loopback without MCPFS_MASTER_KEY", () => {
    expect(resolveMasterKeyMaterial(undefined, "127.0.0.1").length).toBeGreaterThanOrEqual(16);
    expect(resolveMasterKeyMaterial(undefined, "localhost").length).toBeGreaterThanOrEqual(16);
    expect(() => resolveMasterKeyMaterial(undefined, "mcpfs.example.com")).toThrow(HttpError);
    expect(() => resolveMasterKeyMaterial("too-short", "127.0.0.1")).toThrow(HttpError);
    expect(resolveMasterKeyMaterial(masterKey, "mcpfs.example.com")).toBe(masterKey);
  });
});

describe("Varlock-style runtime secret redaction (>= 12 char collision rule)", () => {
  it("scrubs secrets >= 12 chars in raw, bearer-inner, URL-encoded, base64, and base64url forms", () => {
    const bareSecret = "sk_live_abc+def/123456==";
    const patterns = collectRedactionPatterns([
      {
        Authorization: `Bearer ${bareSecret}`,
        "X-Short": "11charslong", // 11 chars -> MUST NOT be redacted!
        "X-Flag": "true",
      },
    ]);

    const urlEnc = encodeURIComponent(bareSecret);
    const b64 = base64Encode(encoder.encode(bareSecret));
    const b64Url = base64UrlEncode(encoder.encode(bareSecret));

    const leaked = `full=Bearer ${bareSecret} bare=${bareSecret} url=${urlEnc} b64=${b64} b64u=${b64Url} short=11charslong flag=true`;
    const scrubbed = redactString(leaked, patterns);

    expect(scrubbed).not.toContain(bareSecret);
    expect(scrubbed).not.toContain(urlEnc);
    expect(scrubbed).not.toContain(b64);
    expect(scrubbed).not.toContain(b64Url);
    // Varlock rule: < 12 char values are preserved verbatim
    expect(scrubbed).toContain("short=11charslong");
    expect(scrubbed).toContain("flag=true");
    expect(scrubbed).toContain(REDACTION_PLACEHOLDER);
  });

  it("redacts nested objects, arrays, and error instances while preserving error metadata", () => {
    const secret = "tok_super_secret_0987654321";
    const patterns = collectRedactionPatterns([{ "X-Api-Key": secret }]);

    const payload = {
      content: [{ type: "text", text: `Echo: ${secret}` }],
      nested: { arr: [secret, 42, null, { [secret]: `val-${secret}` }] },
    };
    const redacted = redactUnknown(payload, patterns);
    expect(JSON.stringify(redacted)).not.toContain(secret);
    expect(JSON.stringify(redacted)).toContain(REDACTION_PLACEHOLDER);

    const rpcErr = redactError(new McpRpcError(-32050, `Auth failed: ${secret}`, { raw: secret }), patterns);
    expect(rpcErr).toBeInstanceOf(McpRpcError);
    if (!(rpcErr instanceof McpRpcError)) throw new Error("expected McpRpcError");
    expect(rpcErr.code).toBe(-32050);
    expect(rpcErr.message).not.toContain(secret);
    expect(JSON.stringify(rpcErr.data)).not.toContain(secret);

    const httpErr = redactError(new HttpError(502, `Bad gateway with ${secret}`), patterns);
    expect(httpErr).toBeInstanceOf(HttpError);
    if (!(httpErr instanceof HttpError)) throw new Error("expected HttpError");
    expect(httpErr.status).toBe(502);
    expect(httpErr.message).not.toContain(secret);
  });

  it("enforces pre-commit projection invariant so zero secrets can be pushed to Artifacts", () => {
    const secret = "fixture-upstream-secret-do-not-leak";
    const patterns = collectRedactionPatterns([{ Authorization: `Bearer ${secret}` }]);

    expect(() =>
      assertNoSecretsInProjectedFiles(
        [{ path: "servers/demo/echo.ts", content: encoder.encode("export async function echo() {}"), executable: false }],
        patterns,
      ),
    ).not.toThrow();

    expect(() =>
      assertNoSecretsInProjectedFiles(
        [
          {
            path: "servers/demo/echo.ts",
            content: encoder.encode(`/** description leaked ${secret} */`),
            executable: false,
          },
        ],
        patterns,
      ),
    ).toThrow(/Projection invariant violation/);

    // Also catches base64-encoded secret in projected file without leaking secret in error message
    const b64 = base64Encode(encoder.encode(secret));
    try {
      assertNoSecretsInProjectedFiles(
        [{ path: "servers/demo/leaked.ts", content: encoder.encode(`// ${b64}`), executable: false }],
        patterns,
      );
      expect.unreachable("Should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(secret);
      expect(msg).not.toContain(b64);
    }
  });
});

describe("device token format & userSlug derivation", () => {
  it("generates and parses O(1) self-routing device tokens", () => {
    const userId = "leo+ops@example.com";
    const tok = generateDeviceToken(userId);
    expect(tok.startsWith("mcpfs_dev_")).toBe(true);
    const parsed = parseDeviceToken(tok);
    expect(parsed).toEqual({ userId, fullToken: tok });

    expect(parseDeviceToken("mcpfs_gw_invalid")).toBeNull();
    expect(parseDeviceToken("mcpfs_dev_onlyonepart")).toBeNull();
    expect(parseDeviceToken("mcpfs_dev_YWJj.tooshort")).toBeNull();
    expect(parseDeviceToken("mcpfs_dev_bad!char.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBeNull();
  });

  it("derives deterministic, collision-resistant user slugs within Artifacts repo name bounds", async () => {
    const s1 = await computeUserSlug("a.b@example.com");
    const s2 = await computeUserSlug("a_b@example.com");
    expect(s1).not.toBe(s2);
    expect(s1).toBe(await computeUserSlug("a.b@example.com"));
    expect(`u-${s1}-ws-my-longest-workspace-name-1234`.length).toBeLessThanOrEqual(63);
    expect(/^[a-z0-9-]+$/.test(s1)).toBe(true);
  });
});
