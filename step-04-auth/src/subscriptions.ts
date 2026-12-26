import type { Identity } from "./notes.ts";

// Only live subscription callbacks are held here. Notes and authorization
// decisions are never cached. Delivery is best effort within one isolate.
const listeners = new Map<string, Set<() => void>>();
const key = (identity: Identity) => JSON.stringify([identity.orgId, identity.userId]);

export function publishNoteChange(identity: Identity) {
  for (const notify of listeners.get(key(identity)) ?? []) notify();
}

export function trackSubscription(
  request: Request, response: Response, identity: Identity, notify: () => void,
): Response {
  if (request.headers.get("mcp-method") !== "subscriptions/listen" ||
      !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
  const scope = key(identity);
  const group = listeners.get(scope) ?? new Set<() => void>();
  group.add(notify);
  listeners.set(scope, group);
  const reader = response.body.getReader();
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    group.delete(notify);
    if (!group.size) listeners.delete(scope);
    request.signal.removeEventListener("abort", abort);
  };
  const abort = () => { cleanup(); void reader.cancel().catch(() => {}); };
  request.signal.addEventListener("abort", abort, { once: true });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) { cleanup(); controller.close(); }
        else controller.enqueue(chunk.value);
      } catch (error) { cleanup(); controller.error(error); }
    },
    async cancel(reason) { cleanup(); await reader.cancel(reason); },
  });
  return new Response(body, response);
}
