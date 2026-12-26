import { bindings, defineConfig } from "cf/config";

import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "learn-mcp-step-03",
    compatibilityDate: "2026-12-25",
    entrypoint,
    env: {
      NOTES: bindings.kv({ id: "2fdf5cf4c0f34347bc74fdca1006a5c3", dev: { remote: false } }),
    },
  },
});
