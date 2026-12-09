import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const persistPath = process.env.MCPFS_PERSIST_TO;

export default defineConfig({
  plugins: [
    react(),
    cloudflare({
      persistState: persistPath ? { path: persistPath } : true,
    }),
  ],
});
