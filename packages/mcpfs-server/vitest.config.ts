import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { spock } from "vitest-spock/node";

export default defineConfig({
  plugins: [
    spock({
      rootDir: resolve(import.meta.dirname, "../.."),
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 45_000,
  },
});
