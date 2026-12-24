import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

function createServer(): McpServer {
  const server = new McpServer({ name: "Stockroom Hello World", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      description: "Greet a person by name. Use this when someone asks for a greeting.",
      inputSchema: { name: z.string().min(1).describe("The person's name") },
    },
    async ({ name }) => ({ content: [{ type: "text", text: `Hello, ${name}!` }] }),
  );

  server.registerTool(
    "get_time",
    {
      description: "Get the current time, optionally in an IANA timezone such as Asia/Karachi.",
      inputSchema: { timezone: z.string().optional().describe("IANA timezone; defaults to UTC") },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      try {
        const time = new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: zone,
        }).format(new Date());
        return { content: [{ type: "text", text: time }] };
      } catch {
        return {
          content: [{ type: "text", text: `Invalid IANA timezone: ${zone}` }],
          isError: true,
        };
      }
    },
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
};
