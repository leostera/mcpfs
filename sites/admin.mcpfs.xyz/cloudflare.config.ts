import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Private operations & analytics admin console served on admin.mcpfs.xyz.
 *
 * Binds its own SQLite Admin Durable Object (auth sessions, analytics cache, saved SQL),
 * Analytics SQL binding (zero-token SQL queries over events.analyticsEngine.mcpfs_events),
 * and cross-Worker KeystoneDB bindings to mcpfs's waitlist table for live waitlist control.
 */
export default defineConfig(({ mode }) => {
  const local = mode === "development" || mode === "test";
  return {
    accountId: "0f436d2aabf1f872be90b8dd9d5715e6",
    worker: {
      name: "mcpfs-admin",
      entrypoint,
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat"],
      observability: { enabled: true },
      workersDev: false,
      previewUrls: false,
      domains: local ? [] : ["admin.mcpfs.xyz"],
      triggers: local
        ? []
        : [triggers.fetch({ pattern: "admin.mcpfs.xyz/*", zone: "mcpfs.xyz" })],
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api/*", "/mcp", "/health"],
      },
      env: {
        ASSETS: bindings.assets(),
        ADMIN: bindings.durableObject({ worker: "mcpfs-admin", exportName: "Admin" }),
        KEYSTONE_SHARD: bindings.durableObject({ worker: "mcpfs", exportName: "KeystoneShardDO" }),
        KEYSTONE_ROUTER: bindings.durableObject({
          worker: "mcpfs",
          exportName: "KeystoneRouterDO",
        }),
        ANALYTICS_SQL: bindings.analyticsSql(),
        EMAIL: bindings.sendEmail(),
      },
      exports: {
        Admin: exports.durableObject({ storage: "sqlite" }),
      },
    },
  };
});
