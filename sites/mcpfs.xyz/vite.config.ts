import { cloudflare } from "@cloudflare/vite-plugin";
import { mcpfsAssets } from "@mcpfs/worker/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare(), mcpfsAssets()],
});
