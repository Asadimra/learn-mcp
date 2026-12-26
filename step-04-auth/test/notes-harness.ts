import { createMcpHandler } from "agents/mcp/server";
import { createNotesServer, type Identity } from "../src/notes.ts";

export function notesHarness(identity: Identity) {
  let handler: ReturnType<typeof createMcpHandler> | undefined;
  return {
    fetch(request: Request, env: Env, ctx: ExecutionContext) {
      handler ??= createMcpHandler(() => createNotesServer(
        env.NOTES, identity, async () => [], () => handler?.notify.resourcesChanged(),
      ));
      return handler(request, env, ctx);
    },
  };
}

export default notesHarness({ userId: "test-user", orgId: "test-org", role: "admin" });
