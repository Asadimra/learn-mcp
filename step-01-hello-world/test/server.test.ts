import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("greet request isolation", () => {
  it("returns each caller's own name across 20 concurrent requests", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `Learner-${index}`);
    const responses = await Promise.all(
      names.map(async (name, id) => {
        const response = await SELF.fetch("http://worker.local/mcp", {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "greet", arguments: { name } },
          }),
        });
        expect(response.ok, `${response.status}: ${await response.clone().text()}`).toBe(true);
        const body = await response.text();
        const json = response.headers.get("content-type")?.includes("application/json")
          ? body
          : body.split(/\r?\n/).find((line) => line.startsWith("data: "))?.slice(6);
        if (!json) throw new Error(`MCP response did not contain a JSON message: ${body}`);
        return JSON.parse(json) as {
          result?: { content?: Array<{ type: string; text?: string }> };
        };
      }),
    );

    for (const [index, name] of names.entries()) {
      expect(responses[index]?.result?.content?.[0]?.text).toBe(`Hello, ${name}!`);
    }
  });
});
