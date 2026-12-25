import { bindings, defineConfig } from "cf/config";

import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "learn-mcp-step-02",
    compatibilityDate: "2026-12-25",
    entrypoint,
    env: {
      NOTES: bindings.kv({ id: "72a8cdb2f6d346d59d0b952cb34442ee", dev: { remote: false } }),
    },
  },
});
