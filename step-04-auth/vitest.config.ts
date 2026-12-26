import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { randomUUID } from "node:crypto";

// Give each test run fresh local storage without touching development data.
process.env.STEP04_TEST_STORAGE_ID = randomUUID();

export default defineConfig({
  plugins: [cloudflareTest({ config: true, remoteBindings: false })],
  test: { include: ["test/**/*.test.ts"] },
});
