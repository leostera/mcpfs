import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "mcpfs",
    entrypoint,
    compatibilityDate: "2026-12-08",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    env: {
      ARTIFACTS: bindings.artifacts({ namespace: "mcpfs", dev: { remote: false } }),
      BUNDLES: bindings.durableObject({ worker: "mcpfs", exportName: "McpfsBundleDO" }),
    },
    exports: {
      McpfsBundleDO: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
