import { DurableObject } from "cloudflare:workers";
import type { BundleConfig, GatewayTokenRecord, SyncRecord } from "./types";

const CONFIG_KEY = "config";
const SYNC_KEY = "last_sync";
const TOKENS_KEY = "gateway_tokens";

export class McpfsBundleDO extends DurableObject<Env> {
  async setConfig(config: BundleConfig): Promise<BundleConfig> {
    await this.ctx.storage.put(CONFIG_KEY, config);
    return config;
  }

  async getConfig(): Promise<BundleConfig | null> {
    return (await this.ctx.storage.get<BundleConfig>(CONFIG_KEY)) ?? null;
  }

  async setLastSync(record: SyncRecord): Promise<void> {
    await this.ctx.storage.put(SYNC_KEY, record);
  }

  async getLastSync(): Promise<SyncRecord | null> {
    return (await this.ctx.storage.get<SyncRecord>(SYNC_KEY)) ?? null;
  }

  async mintGatewayToken(ttlSeconds: number): Promise<{ token: string; expiresAt: string }> {
    const rawBytes = new Uint8Array(24);
    crypto.getRandomValues(rawBytes);
    const token = `mcpfs_gw_${toBase64Url(rawBytes)}`;
    const hash = await sha256Hex(token);
    const now = Date.now();
    const expiresAt = new Date(now + ttlSeconds * 1000).toISOString();

    const existing = (await this.ctx.storage.get<GatewayTokenRecord[]>(TOKENS_KEY)) ?? [];
    const active = existing.filter((rec) => Date.parse(rec.expiresAt) > now);
    active.push({
      id: crypto.randomUUID(),
      hash,
      createdAt: new Date(now).toISOString(),
      expiresAt,
    });
    await this.ctx.storage.put(TOKENS_KEY, active);
    return { token, expiresAt };
  }

  async verifyGatewayToken(token: string): Promise<boolean> {
    if (!token) return false;
    const hash = await sha256Hex(token);
    const existing = (await this.ctx.storage.get<GatewayTokenRecord[]>(TOKENS_KEY)) ?? [];
    const now = Date.now();
    return existing.some((rec) => rec.hash === hash && Date.parse(rec.expiresAt) > now);
  }
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
