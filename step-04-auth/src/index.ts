import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createAuth, companyMembers, resolveIdentity } from "./auth.ts";
import { notesScope } from "./auth-options.ts";
import { authPage } from "./auth-pages.ts";
import { createNotesServer } from "./notes.ts";
import { publishNoteChange, trackSubscription } from "./subscriptions.ts";
import { hasAccessTokenClaims } from "./access-token.ts";
import { enforceAuthRateLimit } from "./auth-rate-limit.ts";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32 || url.origin !== env.AUTH_ORIGIN) {
      return new Response("Authentication is not configured for this origin.", { status: 503 });
    }
    if (request.method === "GET" && ["/sign-in", "/sign-up", "/consent", "/auth-ui.js"].includes(url.pathname)) {
      return authPage(url.pathname);
    }
    if (url.pathname.startsWith("/api/auth/")) {
      const limited = await enforceAuthRateLimit(request, env);
      if (limited) return limited;
    }
    const auth = createAuth(env);
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
    return requireMcpAuth(auth, async (verifiedRequest, claims) => {
      if (!hasAccessTokenClaims(verifiedRequest, claims, `${env.AUTH_ORIGIN}/api/auth`, `${env.AUTH_ORIGIN}/mcp`) ||
          typeof claims.sub !== "string") return new Response("Unauthorized", { status: 401 });
      const identity = await resolveIdentity(env.AUTH_DB, claims.sub);
      if (!identity) return new Response("Current company membership required.", { status: 403 });
      const handler = createMcpHandler(() => createNotesServer(
        env.NOTES,
        identity,
        () => companyMembers(env.AUTH_DB, identity.orgId),
        () => publishNoteChange(identity),
      ));
      const response = await handler(verifiedRequest, env, ctx);
      return trackSubscription(verifiedRequest, response, identity, () => handler.notify.resourcesChanged());
    }, { resource: `${env.AUTH_ORIGIN}/mcp`, requiredScopes: [notesScope] })(request);
  },
};
