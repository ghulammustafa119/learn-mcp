import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using the same
// cloudflare.config.ts as the deployed Worker.
export default defineConfig({
  plugins: [cloudflareTest({ config: true })],
  // The test files clear and refill the same local KV namespace, so they run
  // one after another rather than at the same time.
  test: { fileParallelism: false },
});
