import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

const persistPath = process.env.MCPFS_PERSIST_TO;

export default defineConfig({
  plugins: [
    cloudflare({
      persistState: persistPath ? { path: persistPath } : true,
    }),
  ],
});
