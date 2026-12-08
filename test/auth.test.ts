import { describe, expect, it } from "vitest";
import {
  authenticateControlPlane,
  clearJwksCache,
  isFixtureEnabled,
} from "../src/auth";
import { HttpError, parseBundleConfigInput } from "../src/types";

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signRs256Jwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const enc = new TextEncoder();
  const h = base64UrlEncode(enc.encode(JSON.stringify(header)));
  const p = base64UrlEncode(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, enc.encode(`${h}.${p}`));
  return `${h}.${p}.${base64UrlEncode(new Uint8Array(sig))}`;
}

describe("control-plane authentication", () => {
  it("fails closed (503) on remote hosts when no auth env vars are configured", async () => {
    const url = new URL("https://mcpfs.example.com/api/bundles/prod/tokens");
    const req = new Request(url, {
      method: "POST",
      headers: {
        // Spoofed Access email header must NOT grant access!
        "Cf-Access-Authenticated-User-Email": "admin@example.com",
      },
    });
    await expect(authenticateControlPlane(req, {}, url)).rejects.toMatchObject({
      status: 503,
    });
  });

  it("ignores spoofed Cf-Access-Authenticated-User-Email even on localhost", async () => {
    const url = new URL("http://127.0.0.1:8787/api/whoami");
    const req = new Request(url, {
      headers: { "Cf-Access-Authenticated-User-Email": "spoofed@evil.com" },
    });
    const id = await authenticateControlPlane(req, {}, url);
    expect(id).toEqual({ authMode: "local-dev", user: "local-dev" });
  });

  it("enforces MCPFS_ADMIN_TOKEN bearer auth when configured", async () => {
    const url = new URL("https://mcpfs.example.com/api/whoami");
    const env = { MCPFS_ADMIN_TOKEN: "super-secret-admin" };

    await expect(authenticateControlPlane(new Request(url), env, url)).rejects.toMatchObject({
      status: 401,
    });

    await expect(
      authenticateControlPlane(
        new Request(url, { headers: { Authorization: "Bearer wrong-token" } }),
        env,
        url,
      ),
    ).rejects.toMatchObject({ status: 401 });

    const id = await authenticateControlPlane(
      new Request(url, { headers: { Authorization: "Bearer super-secret-admin" } }),
      env,
      url,
    );
    expect(id).toEqual({ authMode: "bearer", user: "admin-token" });
  });

  it("cryptographically verifies Cloudflare Access RS256 JWTs against team JWKS", async () => {
    clearJwksCache();
    const generated = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    if (!("publicKey" in generated) || !("privateKey" in generated)) {
      throw new Error("Expected RSA CryptoKeyPair");
    }
    const keyPair = generated;
    const pubJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const jwksFetch: typeof fetch = async () =>
      Response.json({ keys: [{ ...pubJwk, kid: "k1", use: "sig", alg: "RS256" }] });

    const teamDomain = "myteam.cloudflareaccess.com";
    const aud = "aud-tag-123";
    const env = { CF_ACCESS_TEAM_DOMAIN: teamDomain, CF_ACCESS_AUD: aud };
    const url = new URL("https://mcpfs.example.com/api/whoami");
    const nowSec = Math.floor(Date.now() / 1000);

    // Valid token -> extracts verified email from JWT claims (ignoring spoofed header)
    const validJwt = await signRs256Jwt(
      keyPair.privateKey,
      { alg: "RS256", kid: "k1", typ: "JWT" },
      {
        iss: `https://${teamDomain}`,
        aud: [aud],
        email: "real@example.com",
        exp: nowSec + 300,
        nbf: nowSec - 10,
      },
    );
    const ok = await authenticateControlPlane(
      new Request(url, {
        headers: {
          "Cf-Access-Jwt-Assertion": validJwt,
          "Cf-Access-Authenticated-User-Email": "spoofed@evil.com",
        },
      }),
      env,
      url,
      jwksFetch,
    );
    expect(ok).toEqual({ authMode: "cloudflare-access", user: "real@example.com" });

    // Expired JWT -> 401
    const expiredJwt = await signRs256Jwt(
      keyPair.privateKey,
      { alg: "RS256", kid: "k1" },
      {
        iss: `https://${teamDomain}`,
        aud: [aud],
        email: "real@example.com",
        exp: nowSec - 120,
      },
    );
    await expect(
      authenticateControlPlane(
        new Request(url, { headers: { "Cf-Access-Jwt-Assertion": expiredJwt } }),
        env,
        url,
        jwksFetch,
      ),
    ).rejects.toMatchObject({ status: 401 });

    // Wrong AUD -> 401
    const wrongAudJwt = await signRs256Jwt(
      keyPair.privateKey,
      { alg: "RS256", kid: "k1" },
      {
        iss: `https://${teamDomain}`,
        aud: ["other-aud"],
        email: "real@example.com",
        exp: nowSec + 300,
      },
    );
    await expect(
      authenticateControlPlane(
        new Request(url, { headers: { "Cf-Access-Jwt-Assertion": wrongAudJwt } }),
        env,
        url,
        jwksFetch,
      ),
    ).rejects.toMatchObject({ status: 401 });

    // Tampered payload -> 401
    const [h, , s] = validJwt.split(".");
    const fakePayload = base64UrlEncode(
      new TextEncoder().encode(
        JSON.stringify({
          iss: `https://${teamDomain}`,
          aud: [aud],
          email: "attacker@evil.com",
          exp: nowSec + 300,
        }),
      ),
    );
    await expect(
      authenticateControlPlane(
        new Request(url, { headers: { "Cf-Access-Jwt-Assertion": `${h}.${fakePayload}.${s}` } }),
        env,
        url,
        jwksFetch,
      ),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("gates /_fixture/mcp to loopback unless MCPFS_ENABLE_FIXTURE=true", () => {
    expect(isFixtureEnabled(new URL("http://127.0.0.1:8787/_fixture/mcp"), {})).toBe(true);
    expect(isFixtureEnabled(new URL("http://localhost:8787/_fixture/mcp"), {})).toBe(true);
    expect(isFixtureEnabled(new URL("https://mcpfs.example.com/_fixture/mcp"), {})).toBe(false);
    expect(
      isFixtureEnabled(new URL("https://mcpfs.example.com/_fixture/mcp"), {
        MCPFS_ENABLE_FIXTURE: "true",
      }),
    ).toBe(true);
  });

  it("rejects invalid HTTP header names and CR/LF header injection in bundle config", () => {
    expect(() =>
      parseBundleConfigInput("demo", {
        servers: [
          {
            name: "s1",
            url: "https://example.com/mcp",
            headers: { "Bad Header": "ok" },
          },
        ],
      }),
    ).toThrow(HttpError);

    expect(() =>
      parseBundleConfigInput("demo", {
        servers: [
          {
            name: "s1",
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer ok\r\nX-Injected: 1" },
          },
        ],
      }),
    ).toThrow(HttpError);
  });
});
