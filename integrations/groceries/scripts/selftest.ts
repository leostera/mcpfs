import { runSelfTest } from "../src/selftest.ts";

try {
  await runSelfTest();
} catch {
  console.error("FAIL offline self-test at the last CHECK above. Run npm test for detailed diagnostics. No network fallback is used.");
  process.exitCode = 1;
}
