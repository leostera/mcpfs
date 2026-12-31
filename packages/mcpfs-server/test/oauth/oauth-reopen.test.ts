import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  RpcTarget: class RpcTarget {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

import { Account } from "../../src/account-do.js";
import { encryptJsonEnvelope, sha256Hex } from "../../src/secrets.js";
import { generateOAuthFlowToken, generatePkceVerifier, unsealFlowState } from "../../src/mcp-oauth.js";

function makeInMemoryOAuthSql(params: {
  flowHash: string;
  serverName: string;
  codeVerifier: string;
  expiresAtMs: number;
  discoveryJson: string;
  oauthClientEnc: string;
}) {
  const flowRow = {
    flow_hash: params.flowHash,
    // Active-only/legacy links have no pending-candidate binding.
    flow_id: null as string | null,
    server_name: params.serverName,
    code_verifier: params.codeVerifier,
    cookie_nonce_hash: null as string | null,
    opened: 0,
    redeemed: 0,
    created_at_ms: Date.now(),
    expires_at_ms: params.expiresAtMs,
    return_to: null as string | null,
  };
  const serverRow = {
    name: params.serverName,
    url: "https://mcp.example.com/mcp",
    kind: "mcp",
    connector_config_json: null,
    headers_enc: null,
    has_headers: 0,
    updated_at: new Date().toISOString(),
    status: "needs_sign_in",
    last_error: null,
    oauth_discovery_json: params.discoveryJson,
    oauth_client_enc: params.oauthClientEnc,
    oauth_grant_enc: null,
    oauth_generation: 0,
    oauth_expires_at_ms: null,
  };

  const sql = {
    exec<T extends Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const q = query.trim();
      if (q.startsWith("SELECT user_id")) {
        return {
          toArray: () => [
            {
              user_id: "alice",
              user_slug: "alice",
              config_version: 1,
              next_oauth_generation: 1,
              servers_repo: "u-alice-servers",
              servers_remote: "https://artifacts.example/u-alice-servers.git",
              skills_repo: "u-alice-skills",
              skills_remote: "https://artifacts.example/u-alice-skills.git",
              home_repo: null,
              home_remote: null,
              self_origin: "https://alice.mcpfs.xyz",
              created_at: "2026-01-01T00:00:00.000Z",
            } as unknown as T,
          ],
        };
      }
      if (q.includes("FROM oauth_flows WHERE flow_hash = ?")) {
        return {
          toArray: () => (bindings[0] === flowRow.flow_hash ? [{ ...flowRow } as unknown as T] : []),
        };
      }
      if (q.includes("FROM pending_oauth_servers")) {
        return { toArray: () => [] as T[] };
      }
      if (q.includes("FROM servers WHERE name = ?")) {
        return {
          toArray: () => (bindings[0] === serverRow.name ? [{ ...serverRow } as unknown as T] : []),
        };
      }
      if (q.startsWith("UPDATE oauth_flows") && q.includes("SET opened = 1, cookie_nonce_hash = ?")) {
        const [nonceHash, , fh, now] = bindings;
        if (fh === flowRow.flow_hash && flowRow.redeemed === 0 && flowRow.expires_at_ms > Number(now)) {
          flowRow.opened = 1;
          flowRow.cookie_nonce_hash = String(nonceHash);
          return { toArray: () => [{ flow_hash: flowRow.flow_hash } as unknown as T] };
        }
        return { toArray: () => [] as T[] };
      }
      if (q.startsWith("UPDATE oauth_flows SET redeemed = 1")) {
        const [fh] = bindings;
        if (fh === flowRow.flow_hash && flowRow.opened === 1 && flowRow.redeemed === 0) {
          flowRow.redeemed = 1;
          return { toArray: () => [{ flow_hash: flowRow.flow_hash } as unknown as T] };
        }
        return { toArray: () => [] as T[] };
      }
      return { toArray: () => [] as T[] };
    },
  };

  return { sql, flowRow };
}

describe("OAuth sign-in link re-opening across browsers", () => {
  it("allows re-opening an unredeemed link in another browser, rotates the CSRF cookie nonce, and rejects the earlier browser", async () => {
    const origin = "https://alice.mcpfs.xyz";
    const masterKey = "test-master-key-for-reopen-1234567890";
    const fullFlowToken = generateOAuthFlowToken("alice");
    const flowHash = await sha256Hex(fullFlowToken);
    const codeVerifier = generatePkceVerifier();
    const oauthClientEnc = await encryptJsonEnvelope({
      payload: { clientId: "cid-123", registeredAt: new Date().toISOString() },
      purpose: "oauth-client",
      accountId: "alice",
      serverName: "linear",
      masterKeyMaterial: masterKey,
    });
    const discoveryJson = JSON.stringify({
      resource: "https://mcp.example.com/mcp",
      issuer: "https://auth.example.com",
      authorizationEndpoint: "https://auth.example.com/authorize",
      tokenEndpoint: "https://auth.example.com/token",
      scopes: ["read"],
    });

    const { sql, flowRow } = makeInMemoryOAuthSql({
      flowHash,
      serverName: "linear",
      codeVerifier,
      expiresAtMs: Date.now() + 300_000,
      discoveryJson,
      oauthClientEnc,
    });

    const ctx = {
      storage: {
        sql,
        transactionSync: <T>(fn: () => T) => fn(),
        getAlarm: async () => null,
        setAlarm: async () => {},
        deleteAlarm: async () => {},
      },
      blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
      getWebSockets: () => [],
    };
    const env = { MCPFS_MASTER_KEY: masterKey };

    const account = Object.create(Account.prototype) as Account;
    Object.assign(account, { ctx, env });

    // A missing candidate must not silently fall back to the active profile.
    flowRow.flow_id = "missing-candidate";
    expect(await account.openOAuthFlow("alice", fullFlowToken, origin)).toMatchObject({ ok: false, status: 400 });
    expect(flowRow.opened).toBe(0);
    flowRow.flow_id = null;

    // 1. Wrong browser opens link first -> succeeds and binds cookieNonceA.
    const first = await account.openOAuthFlow("alice", fullFlowToken, origin);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const nonceAHash = await sha256Hex(first.value.cookieNonce);
    expect(flowRow.cookie_nonce_hash).toBe(nonceAHash);

    // 2. User copies the SAME URL into the right browser -> succeeds and rotates to cookieNonceB!
    const second = await account.openOAuthFlow("alice", fullFlowToken, origin);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.cookieNonce).not.toBe(first.value.cookieNonce);
    const nonceBHash = await sha256Hex(second.value.cookieNonce);
    expect(flowRow.cookie_nonce_hash).toBe(nonceBHash);

    // Sealed state in second redirect carries nonceBHash.
    const secondState = new URL(second.value.authorizeUrl).searchParams.get("state") ?? "";
    const unsealed = await unsealFlowState(secondState, masterKey);
    expect(unsealed?.nonceHash).toBe(nonceBHash);

    // 3. Stale callback from wrong browser (nonceAHash) MUST be rejected with 403 CSRF!
    const staleAttempt = await account.completeOAuthFlow("alice", {
      flowHash,
      cookieNonceHash: nonceAHash,
      code: "auth-code-1",
      selfOrigin: origin,
    });
    expect(staleAttempt.ok).toBe(false);
    if (!staleAttempt.ok) {
      expect(staleAttempt.status).toBe(403);
    }
    expect(flowRow.redeemed).toBe(0);

    // 4. Once redeemed, re-opening the link MUST be rejected with 400.
    flowRow.redeemed = 1;
    const afterRedeem = await account.openOAuthFlow("alice", fullFlowToken, origin);
    expect(afterRedeem.ok).toBe(false);
    if (!afterRedeem.ok) {
      expect(afterRedeem.status).toBe(400);
    }
  });
});
