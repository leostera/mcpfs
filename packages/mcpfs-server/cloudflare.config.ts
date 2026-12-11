import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Local development and Worker binding typegen configuration for the reusable
 * `@mcpfs/worker` package. Production deployments live in `sites/mcpfs.xyz`.
 */
export default defineConfig(() => ({
  worker: {
    name: "mcpfs",
    entrypoint,
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat"],
    observability: { enabled: true },
    workersDev: false,
    previewUrls: false,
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
        "/_fixture/*",
      ],
    },
    env: {
      ASSETS: bindings.assets(),
      CDN: bindings.r2({ name: "mcpfs-cdn" }),
      ARTIFACTS: bindings.artifacts({ namespace: "mcpfs", dev: { remote: false } }),
      ACCOUNTS: bindings.durableObject({ worker: "mcpfs", exportName: "Account" }),
      IDENTITIES: bindings.durableObject({ worker: "mcpfs", exportName: "Identity" }),
      SIGNUP_GATE: bindings.durableObject({ worker: "mcpfs", exportName: "SignupGate" }),
      ANALYTICS: bindings.analyticsEngineDataset({ name: "mcpfs_events" }),
      EMAIL: bindings.sendEmail(),
      LOADER: bindings.workerLoader(),
    },
    exports: {
      Account: exports.durableObject({ storage: "sqlite" }),
      Identity: exports.durableObject({ storage: "sqlite" }),
      SignupGate: exports.durableObject({ storage: "sqlite" }),
    },
  },
}));
