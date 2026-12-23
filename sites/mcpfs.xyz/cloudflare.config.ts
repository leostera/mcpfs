import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
  const local = mode === "development" || mode === "test";
  return {
    accountId: "0f436d2aabf1f872be90b8dd9d5715e6",
    worker: {
      name: "mcpfs",
      entrypoint,
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
      observability: { enabled: true },
      workersDev: false,
      previewUrls: false,
      domains: local ? [] : ["mcpfs.xyz"],
      triggers: local ? [] : [triggers.fetch({ pattern: "*.mcpfs.xyz/*", zone: "mcpfs.xyz" })],
      assets: {
        htmlHandling: "none",
        notFoundHandling: "none",
        runWorkerFirst: [
          "/",
          "/apps",
          "/apps/",
          "/api/*",
          "/auth/click",
          "/auth/session",
          "/auth/mcp/*",
          "/oauth/*",
          "/mcp",
          "/.well-known/*",
          "/health",
          "/favicon.svg",
          "/setup.md",
          "/privacy",
          "/privacy/",
          "/changelog",
          "/changelog/*",
          "/llms.txt",
          "/install.sh",
          "/_fixture/*",
        ],
      },
      env: {
        ASSETS: bindings.assets(),
        CDN: bindings.r2({ name: "mcpfs-cdn" }),
        ARTIFACTS: bindings.artifacts({ namespace: "mcpfs", dev: { remote: false } }),
        ACCOUNTS: bindings.durableObject({ worker: "mcpfs", exportName: "Account" }),
        IDENTITIES: bindings.durableObject({ worker: "mcpfs", exportName: "Identity" }),
        KEYSTONE_SHARD: bindings.durableObject({ worker: "mcpfs", exportName: "KeystoneShardDO" }),
        KEYSTONE_ROUTER: bindings.durableObject({
          worker: "mcpfs",
          exportName: "KeystoneRouterDO",
        }),
        FLAGS: bindings.flagship({ id: "9049259c-4ee1-4cf3-b33f-57a415b7dfb0" }),
        ANALYTICS: bindings.analyticsEngineDataset({ name: "mcpfs_events" }),
        EMAIL: bindings.sendEmail(),
        LOADER: bindings.workerLoader(),
      },
      exports: {
        Account: exports.durableObject({ storage: "sqlite" }),
        Identity: exports.durableObject({ storage: "sqlite" }),
        SignupGate: exports.durableObject({ state: "deleted" }),
        KeystoneShardDO: exports.durableObject({ storage: "sqlite" }),
        KeystoneRouterDO: exports.durableObject({ storage: "sqlite" }),
        Keystone: exports.worker(),
      },
    },
  };
});
