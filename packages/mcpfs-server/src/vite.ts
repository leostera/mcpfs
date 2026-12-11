import { fileURLToPath } from "node:url";

/**
 * Absolute path to the prebuilt mcpfs Web SPA static assets shipped inside
 * `@mcpfs/worker/dist/web`.
 */
export const webAssetsDir: string = fileURLToPath(new URL("./web", import.meta.url).href);

/**
 * Minimal structural Vite plugin type so `@mcpfs/worker/vite` works across
 * Vite major versions without pulling Vite into `@mcpfs/worker`'s runtime
 * dependency tree.
 */
export interface McpfsVitePlugin {
  readonly name: string;
  config(userConfig: { readonly publicDir?: string | false }): { readonly publicDir: string } | undefined;
}

/**
 * Vite plugin for self-hosted `@mcpfs/worker` projects.
 *
 * Points Vite's `publicDir` at the prebuilt mcpfs Web UI SPA shipped inside
 * `@mcpfs/worker` so `@cloudflare/vite-plugin` bundles and uploads it to the
 * Worker's `ASSETS` binding without requiring React or Monaco dependencies in
 * the host project.
 */
export function mcpfsAssets(): McpfsVitePlugin {
  return {
    name: "mcpfs-assets",
    config(userConfig) {
      if (userConfig.publicDir !== undefined) {
        return undefined;
      }
      return { publicDir: webAssetsDir };
    },
  };
}
