import { bindings, defineConfig } from "cf/config";

import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const testStorageId = process.env.VITEST === "true" ? process.env.STEP04_TEST_STORAGE_ID : undefined;

export default defineConfig({
  worker: {
    name: "learn-mcp-step-04",
    compatibilityDate: "2026-12-26",
    entrypoint,
    env: {
      AUTH_ORIGIN: bindings.text(process.env.STEP04_AUTH_ORIGIN ?? "http://localhost:5173"),
      OAUTH_PROVISIONER_USER_ID: bindings.text(process.env.STEP04_OAUTH_PROVISIONER_USER_ID ?? ""),
      AUTH_DB: bindings.d1({ id: testStorageId ?? "24f672c7-5fee-4376-a80a-dbdbdfe6538c", name: "learn-mcp-step-04-auth", dev: { remote: false } }),
      NOTES: bindings.kv({ id: testStorageId?.replaceAll("-", "") ?? "7daf964a13474b70b9d6fb8264e3d49c", dev: { remote: false } }),
    },
  },
});
