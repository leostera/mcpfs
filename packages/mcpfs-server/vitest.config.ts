import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { spock } from "vitest-spock/node";

const CLOUDFLARE_WORKERS_VIRTUAL_ID = "\0cloudflare:workers";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  plugins: [
    spock({
      rootDir: resolve(import.meta.dirname, "../.."),
    }),
    {
      name: "mcpfs-cloudflare-workers-test-stub",
      resolveId(id) {
        if (id === "cloudflare:workers") {
          return CLOUDFLARE_WORKERS_VIRTUAL_ID;
        }
        return undefined;
      },
      load(id) {
        if (id === CLOUDFLARE_WORKERS_VIRTUAL_ID) {
          return [
            "export class DurableObject {}",
            "export class RpcTarget {}",
            "export class WorkerEntrypoint {}",
            "export const exports = {};",
          ].join("\n");
        }
        return undefined;
      },
    },
  ],
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    testTimeout: 60_000,
    hookTimeout: 45_000,
    server: {
      deps: {
        inline: [/keystonedb/, /durability/],
      },
    },
  },
});
