import worker from "./notes-harness.ts";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it } from "vitest";

type ToolResult = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
};

type RpcResponse = {
  result?: unknown;
  error?: unknown;
};

const values = new Map<string, string>();
type StorageOperation = "get" | "put" | "delete" | "list";
let failure: { operation: StorageOperation; occurrence: number; seen: number } | undefined;

function failOn(operation: StorageOperation, occurrence = 1): void {
  failure = { operation, occurrence, seen: 0 };
}

function maybeFail(operation: StorageOperation): void {
  if (failure?.operation !== operation) return;
  failure.seen += 1;
  if (failure.seen === failure.occurrence) {
    failure = undefined;
    throw new Error("simulated storage failure");
  }
}

const notesBinding = {
  async get(key: string, type?: "text" | "json") {
    maybeFail("get");
    const value = values.get(key) ?? null;
    return type === "json" && value !== null ? (JSON.parse(value) as unknown) : value;
  },
  async put(key: string, value: string) {
    maybeFail("put");
    values.set(key, value);
  },
  async delete(key: string) {
    maybeFail("delete");
    values.delete(key);
  },
  async list(options: { prefix?: string; limit?: number; cursor?: string } = {}) {
    maybeFail("list");
    const keys = [...values.keys()]
      .filter((key) => key.startsWith(options.prefix ?? ""))
      .sort();
    const offset = options.cursor ? Number(options.cursor) : 0;
    const limit = options.limit ?? 1000;
    const page = keys.slice(offset, offset + limit).map((name) => ({ name }));
    const nextOffset = offset + page.length;
    return nextOffset < keys.length
      ? { keys: page, list_complete: false as const, cursor: String(nextOffset), cacheStatus: null }
      : { keys: page, list_complete: true as const, cacheStatus: null };
  },
} as unknown as KVNamespace;

async function callRpc(method: string, params: Record<string, unknown> = {}): Promise<RpcResponse> {
  const response = await worker.fetch(
    new Request("http://worker.local/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method,
        params,
      }),
    }),
    { NOTES: notesBinding } as Env,
    {} as ExecutionContext,
  );
  expect(response.ok, `${response.status}: ${await response.clone().text()}`).toBe(true);
  const body = await response.text();
  const json = response.headers.get("content-type")?.includes("application/json")
    ? body
    : body.split(/\r?\n/).find((line) => line.startsWith("data: "))?.slice(6);
  if (!json) throw new Error(`MCP response did not contain a JSON message: ${body}`);
  return JSON.parse(json) as RpcResponse;
}

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const response = await callRpc("tools/call", { name, arguments: args });
  return (response.result as ToolResult | undefined) ?? {};
}

function structured<T>(result: ToolResult): T {
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}

function textOf(result: ToolResult): string {
  return result.content?.[0]?.text ?? "";
}

// Simulate a client that only consumes text blocks, without reading structuredContent.
function dataFromText<T>(result: ToolResult): T {
  const blocks = result.content?.filter((block) => block.type === "text") ?? [];
  expect(blocks).toHaveLength(2);
  const json = blocks[1]?.text;
  if (!json) throw new Error("Missing JSON text content");
  return JSON.parse(json) as T;
}

function expectTextMatchesStructured(result: ToolResult): void {
  expect(result.isError).toBeFalsy();
  expect(dataFromText(result)).toEqual(result.structuredContent);
}

describe("Stockroom notes tools", () => {
  beforeEach(() => {
    values.clear();
    failure = undefined;
  });

  it("creates and retrieves a note from the NOTES KV binding", async () => {
    const created = await callTool("create_note", {
      title: "Karachi Foods follow-up",
      body: "Send the updated price list on Friday.",
      tags: ["follow-up", "pricing"],
    });
    expect(created.isError).toBeFalsy();
    expectTextMatchesStructured(created);
    const createdFromText = dataFromText<{
      id: string; title: string; body: string; tags: string[]; createdAt: string; updatedAt: string;
    }>(created);
    expect(createdFromText.body).toBe("Send the updated price list on Friday.");
    expect(createdFromText.tags).toEqual(["follow-up", "pricing"]);
    expect(new Date(createdFromText.createdAt).toISOString()).toBe(createdFromText.createdAt);
    expect(new Date(createdFromText.updatedAt).toISOString()).toBe(createdFromText.updatedAt);
    const createdNote = structured<{ id: string; title: string; body: string; tags: string[]; createdAt: string; updatedAt: string }>(created);
    expect(textOf(created)).toContain("Created note");
    const id = createdNote.id;
    expect(id).toBeTruthy();
    expect(createdNote).toMatchObject({
      title: "Karachi Foods follow-up",
      body: "Send the updated price list on Friday.",
      tags: ["follow-up", "pricing"],
    });

    const retrieved = await callTool("get_note", { id });
    expect(retrieved.isError).toBeFalsy();
    expectTextMatchesStructured(retrieved);
    expect(dataFromText(retrieved)).toEqual(createdFromText);
    expect(textOf(retrieved)).toContain(`Retrieved note "Karachi Foods follow-up" (${id}).`);
    expect(structured(retrieved)).toMatchObject({
      id,
      title: "Karachi Foods follow-up",
      body: "Send the updated price list on Friday.",
      tags: ["follow-up", "pricing"],
    });
  });

  it("lists notes with the KV cursor and supports both creation orders", async () => {
    const first = await callTool("create_note", { title: "Pagination A", body: "First note" });
    const second = await callTool("create_note", { title: "Pagination B", body: "Second note" });
    const third = await callTool("create_note", { title: "Pagination C", body: "Third note" });
    const ids = [first, second, third].map((result) => structured<{ id: string }>(result).id);
    expect(ids.every(Boolean)).toBe(true);

    const newestPage = await callTool("list_notes", { sort: "newest", limit: 2 });
    expectTextMatchesStructured(newestPage);
    const newest = structured<{
      notes: Array<{ id: string }>;
      nextCursor: string | null;
    }>(newestPage);
    expect(textOf(newestPage)).toContain("Found 2 notes.");
    expect(newest.notes).toHaveLength(2);
    expect(newest.nextCursor).toBeTruthy();
    const pageFromText = dataFromText<{
      notes: Array<{ id: string; title: string; tags: string[]; createdAt: string; updatedAt: string }>;
      nextCursor: string | null;
    }>(newestPage);
    expect(pageFromText.nextCursor).toBe(newest.nextCursor);
    expect(pageFromText.notes[0]).toMatchObject({ tags: [], createdAt: expect.any(String), updatedAt: expect.any(String) });
    for (const note of pageFromText.notes) expect(note).not.toHaveProperty("body");

    const nextPage = await callTool("list_notes", {
      sort: "newest",
      limit: 2,
      cursor: newest.nextCursor ?? undefined,
    });
    expectTextMatchesStructured(nextPage);
    expect(dataFromText<{ nextCursor: string | null }>(nextPage).nextCursor).toBeNull();
    const next = structured<{ notes: Array<{ id: string }> }>(nextPage);
    expect(next.notes).toHaveLength(1);
    expect(new Set([...newest.notes, ...next.notes].map(({ id }) => id))).toEqual(new Set(ids));

    const createdAtById = new Map(
      await Promise.all(
        ids.map(async (id) => {
          const result = await callTool("get_note", { id });
          const note = structured<{ id: string; createdAt: string }>(result);
          return [note.id, Date.parse(note.createdAt)] as const;
        }),
      ),
    );
    const newestTimes = newest.notes.map(({ id }) => createdAtById.get(id) ?? 0);
    expect(newestTimes[0]).toBeGreaterThanOrEqual(newestTimes[1] ?? 0);

    const oldestPage = await callTool("list_notes", { sort: "oldest", limit: 3 });
    const oldest = structured<{ notes: Array<{ id: string }> }>(oldestPage);
    expect(new Set(oldest.notes.map(({ id }) => id))).toEqual(new Set(ids));
    const oldestTimes = oldest.notes.map(({ id }) => createdAtById.get(id) ?? 0);
    expect(oldestTimes[0]).toBeLessThanOrEqual(oldestTimes[1] ?? Number.MAX_SAFE_INTEGER);
    expect(oldestTimes[1]).toBeLessThanOrEqual(oldestTimes[2] ?? Number.MAX_SAFE_INTEGER);
  });

  it("deletes only an existing requested note and reports a missing note", async () => {
    const created = await callTool("create_note", { title: "Delete target", body: "Remove only this note." });
    const id = structured<{ id: string }>(created).id;
    expect(id).toBeTruthy();

    const deleted = await callTool("delete_note", { id });
    expect(deleted.isError).toBeFalsy();
    expectTextMatchesStructured(deleted);
    expect(dataFromText(deleted)).toEqual({ id, deleted: true });
    expect(textOf(deleted)).toContain(`Deleted note ${id}`);
    expect(structured(deleted)).toEqual({ id, deleted: true });

    const missing = await callTool("delete_note", { id });
    expect(missing.isError).toBe(true);
    expect(missing.content).toHaveLength(1);
    expect(textOf(missing)).toContain("nothing was deleted");
  });

  it("returns clear errors for a missing note and invalid tool input", async () => {
    const missing = await callTool("get_note", { id: "note_00000000-0000-0000-0000-000000000000" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("Use list_notes");

    const invalid = await callTool("create_note", { title: " ", body: "" });
    expect(invalid.isError).toBe(true);
    expect(textOf(invalid)).toContain("title");

    const missingInput = await callTool("get_note", {});
    expect(missingInput.isError).toBe(true);
    expect(textOf(missingInput)).toContain("id");
  });

  it("returns recoverable errors for invalid pagination inputs and cursors", async () => {
    const invalidSort = await callTool("list_notes", { sort: "recent" });
    expect(invalidSort.isError).toBe(true);
    expect(textOf(invalidSort)).toContain("sort");

    const invalidLimit = await callTool("list_notes", { limit: 0 });
    expect(invalidLimit.isError).toBe(true);
    expect(textOf(invalidLimit)).toContain("limit");

    const invalidCursor = await callTool("list_notes", { cursor: "not-a-kv-cursor" });
    expect(invalidCursor.isError).toBe(true);
    expect(textOf(invalidCursor)).toContain("without a cursor");
  });

  it("returns actionable storage errors and safely compensates partial writes", async () => {
    failOn("list");
    const listFailure = await callTool("list_notes");
    expect(listFailure.isError).toBe(true);
    expect(textOf(listFailure)).toContain("Retry list_notes");

    const created = await callTool("create_note", { title: "Read failure", body: "Stored note" });
    const createdId = structured<{ id: string }>(created).id;
    failOn("get");
    const getFailure = await callTool("get_note", { id: createdId });
    expect(getFailure.isError).toBe(true);
    expect(textOf(getFailure)).toContain(`Retry get_note with ID ${createdId}`);

    failOn("put", 2);
    const createFailure = await callTool("create_note", { title: "Partial write", body: "Should be rolled back" });
    expect(createFailure.isError).toBe(true);
    expect(textOf(createFailure)).toContain("Use list_notes to check");
    const afterCreateFailure = structured<{ notes: Array<{ title: string }> }>(await callTool("list_notes"));
    expect(afterCreateFailure.notes.map(({ title }) => title)).toEqual(["Read failure"]);

    failOn("delete", 2);
    const deleteFailure = await callTool("delete_note", { id: createdId });
    expect(deleteFailure.isError).toBe(true);
    expect(textOf(deleteFailure)).toContain(`Use get_note to check whether it still exists`);
    const restored = await callTool("get_note", { id: createdId });
    expect(restored.isError).toBeFalsy();
    expect(structured<{ id: string }>(restored).id).toBe(createdId);
  });

  it("advertises output schemas and the planned annotations", async () => {
    const response = await callRpc("tools/list");
    const tools = (response.result as {
      tools: Array<{
        name: string;
        outputSchema?: unknown;
        annotations?: Record<string, unknown>;
      }>;
    }).tools;
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    for (const name of ["list_notes", "get_note", "create_note", "delete_note"]) {
      expect(byName.get(name)?.outputSchema).toBeDefined();
    }
    expect(byName.get("list_notes")?.outputSchema).toHaveProperty("properties.notes");
    expect(byName.get("get_note")?.outputSchema).toHaveProperty("properties.body");
    expect(byName.get("create_note")?.outputSchema).toHaveProperty("properties.createdAt");
    expect(byName.get("delete_note")?.outputSchema).toHaveProperty("properties.deleted");

    expect(byName.get("list_notes")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("get_note")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("create_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(byName.get("delete_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });
});

describe("Stockroom resources and prompts", () => {
  beforeEach(() => {
    values.clear();
    failure = undefined;
  });

  async function createNote(title: string, tags: string[] = []) {
    const result = await callTool("create_note", { title, body: "Details for " + title, tags });
    expect(result.isError).toBeFalsy();
    return structured<{ id: string }>(result).id;
  }

  it("lists the template and reads a note by its URI", async () => {
    const id = await createNote("Price review", ["pricing"]);
    const uri = "note://" + id;
    const templates = await callRpc("resources/templates/list");
    expect(templates.result).toMatchObject({
      resourceTemplates: [{ name: "note", uriTemplate: "note://{id}", mimeType: "text/plain" }],
    });
    const listed = await callRpc("resources/list");
    expect(listed.result).toMatchObject({
      resources: [{ uri, name: id, title: "Price review", mimeType: "text/plain" }],
    });
    const read = await callRpc("resources/read", { uri });
    expect(read.result).toMatchObject({
      contents: [{ uri, mimeType: "text/plain", text: "Price review\nTags: pricing\n\nDetails for Price review" }],
    });
    const missing = await callRpc("resources/read", { uri: "note://note_00000000-0000-0000-0000-000000000000" });
    expect(missing.error).toBeDefined();
    expect((await callRpc("resources/read", { uri: "note://invalid" })).error).toBeDefined();
    await callTool("delete_note", { id });
    expect((await callRpc("resources/read", { uri })).error).toBeDefined();
  });

  it("continues resource pages without duplicates on a stable index", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 23; i++) ids.push(await createNote("Note " + i));
    const first = (await callRpc("resources/list")).result as {
      resources: Array<{ uri: string }>; nextCursor?: string;
    };
    expect(first.resources).toHaveLength(20);
    expect(first.nextCursor).toMatch(/^notes-resources-v2:org:test-org:user:test-user:/);
    const second = (await callRpc("resources/list", { cursor: first.nextCursor })).result as typeof first;
    expect(second.resources).toHaveLength(3);
    expect(second.nextCursor).toBeUndefined();
    const uris = [...first.resources, ...second.resources].map(({ uri }) => uri);
    expect(new Set(uris)).toEqual(new Set(ids.map((id) => "note://" + id)));
    expect(uris).toHaveLength(new Set(uris).size);
    expect((await callRpc("resources/list", { cursor: "notes-kv-v1:newest:1" })).error).toBeDefined();
    expect((await callRpc("resources/list", { cursor: "notes-resources-v1:" })).error).toBeDefined();
  });

  it("skips stale index entries and reports storage errors", async () => {
    const id = await createNote("Stale");
    values.delete("org:test-org:user:test-user:note:" + id);
    expect((await callRpc("resources/list")).result).toMatchObject({ resources: [] });
    failOn("list");
    expect((await callRpc("resources/list")).error).toBeDefined();
  });

  it("serves resources and prompts with the modern request envelope", async () => {
    const id = await createNote("Modern", ["review"]);
    const modernCall = async (method: string, params: Record<string, unknown>, name?: string) => {
      const response = await worker.fetch(new Request("http://worker.local/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(name ? { "mcp-name": name } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }), { NOTES: notesBinding } as Env, {} as ExecutionContext);
      expect(response.ok).toBe(true);
      return await response.json() as RpcResponse;
    };
    expect((await modernCall("resources/list", {})).result).toMatchObject({
      resources: [{ uri: "note://" + id, title: "Modern" }],
    });
    expect((await modernCall("resources/read", { uri: "note://" + id }, "note://" + id)).result).toMatchObject({
      contents: [{ uri: "note://" + id, text: expect.stringContaining("review") }],
    });
    expect((await modernCall("prompts/get", { name: "summarize_notes", arguments: {} }, "summarize_notes")).result)
      .toMatchObject({ messages: [{ role: "user", content: { type: "text" } }] });
  });

  it("lists and retrieves the prompt with and without a tag", async () => {
    const listed = await callRpc("prompts/list");
    expect(listed.result).toMatchObject({
      prompts: [{ name: "summarize_notes", arguments: [{ name: "tag", required: false }] }],
    });
    const getPrompt = async (args: Record<string, string>) =>
      callRpc("prompts/get", { name: "summarize_notes", arguments: args });
    const plain = (await getPrompt({})).result as { messages: Array<{ role: string; content: { text: string } }> };
    expect(plain.messages[0]?.role).toBe("user");
    expect(plain.messages[0]?.content.text).toContain("Include all notes");
    const tagged = (await getPrompt({ tag: "pricing" })).result as typeof plain;
    const text = tagged.messages[0]?.content.text;
    expect(text).toContain("resources/list");
    expect(text).toContain("nextCursor");
    expect(text).toContain("resources/read");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain('exact tag "pricing"');
    expect(text).toContain("citing the note URIs");
    expect((await getPrompt({ tag: "x".repeat(41) })).error).toBeDefined();
    expect(values.size).toBe(0);
  });

  it("delivers list changes to an opted-in stream on the same handler only", async () => {
    const request = new Request("http://worker.local/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "subscriptions/listen",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: "listen-test", method: "subscriptions/listen",
        params: {
          notifications: { resourcesListChanged: true },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const response = await worker.fetch(request, { NOTES: notesBinding } as Env, {} as ExecutionContext);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const nextEvent = async () => {
      while (!buffer.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Subscription closed");
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      const end = buffer.indexOf("\n\n");
      const event = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return event;
    };
    const separate = createMcpHandler(() => new McpServer({ name: "separate", version: "1.0.0" }));
    try {
      expect(await nextEvent()).toContain("notifications/subscriptions/acknowledged");
      const pending = nextEvent();
      separate.notify.resourcesChanged();
      failOn("put");
      expect((await callTool("create_note", { title: "Failed", body: "Failure" })).isError).toBe(true);
      const early = await Promise.race([
        pending.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 30)),
      ]);
      expect(early).toBe(false);
      const id = await createNote("Notify");
      expect(await pending).toContain("notifications/resources/list_changed");
      const deletedEvent = nextEvent();
      expect((await callTool("delete_note", { id })).isError).toBeFalsy();
      expect(await deletedEvent).toContain("notifications/resources/list_changed");
    } finally {
      await reader.cancel();
    }
  });
});
