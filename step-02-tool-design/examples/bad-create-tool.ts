import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/** Educational example only. Nothing in the production server imports or calls this function. */
export function registerBadTool(server: McpServer): void {
  server.registerTool(
    "do_thing",
    {
      inputSchema: {
        value: z.string().optional(),
      },
    },
    async () => ({
      content: [{ type: "text" as const, text: "Done." }],
    }),
  );
}
