import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { spock } from "vitest-spock/node";

const localSpock = join(homedir(), ".local", "bin", "spock");
const spockBin = process.env.SPOCK_BIN ?? (existsSync(localSpock) ? localSpock : undefined);

export default defineConfig({
  plugins: [
    spock({
      rootDir: resolve(import.meta.dirname, "../.."),
      ...(spockBin ? { spockBin } : {}),
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 45_000,
  },
});
