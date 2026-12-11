import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Client-only Vite build used by `build:pkg` to bundle the mcpfs Web SPA
 * into `dist/web/` inside the published `@mcpfs/worker` npm package.
 */
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist/web",
    emptyOutDir: true,
  },
});
