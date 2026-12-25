import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

type Note = {
  id: string;
  title: string;
  body: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
};

const noteIdSchema = z
  .string()
  .regex(/^note_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  .describe("The note ID returned by create_note or list_notes.");

const noteOutputSchema = {
  id: z.string(),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
};

const noteSummaryOutputSchema = {
  id: z.string(),
  title: z.string(),
  tags: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
};

const notePrefix = "note:record:";
const newestIndexPrefix = "note:index:newest:";
const oldestIndexPrefix = "note:index:oldest:";
// Keep only the binding handle here; note data lives in KV between requests.
let notesBinding: KVNamespace;

function noteKey(id: string): string {
  return `${notePrefix}${id}`;
}

function noteIndexKeys(note: Note): [string, string] {
  const timestamp = Date.parse(note.createdAt);
  const forwardTime = String(timestamp).padStart(13, "0");
  const reverseTime = String(Number.MAX_SAFE_INTEGER - timestamp).padStart(16, "0");
  return [
    `${newestIndexPrefix}${reverseTime}:${note.id}`,
    `${oldestIndexPrefix}${forwardTime}:${note.id}`,
  ];
}

function cursorPrefix(sort: "newest" | "oldest"): string {
  return `notes-kv-v1:${sort}:`;
}

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function resultContent(summary: string, data: unknown) {
  return [
    { type: "text" as const, text: summary },
    { type: "text" as const, text: JSON.stringify(data) },
  ];
}

async function readNote(id: string): Promise<Note | null> {
  return notesBinding.get<Note>(noteKey(id), "json");
}

function createServer(): McpServer {
  const server = new McpServer({ name: "Stockroom Notes", version: "1.0.0" });

  server.registerTool(
    "list_notes",
    {
      description:
        "List Stockroom account notes as short summaries in creation order. Use this to find notes or continue a previous page; use get_note for one note's full body. Pass the returned cursor to continue listing.",
      outputSchema: {
        notes: z.array(z.object(noteSummaryOutputSchema)),
        nextCursor: z.string().nullable(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        sort: z
          .enum(["newest", "oldest"])
          .default("newest")
          .describe("Order notes by creation time, newest or oldest first."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum number of notes to return, from 1 to 50."),
        cursor: z
          .string()
          .min(1)
          .max(1000)
          .optional()
          .describe("Opaque cursor from the previous list_notes result; omit for the first page."),
      },
    },
    async ({ sort, limit, cursor }) => {
      let kvCursor: string | undefined;
      if (cursor !== undefined) {
        const prefix = cursorPrefix(sort);
        if (!cursor.startsWith(prefix) || cursor.length === prefix.length) {
          return toolError(
            `That page cursor is invalid for the ${sort} sort order. Call list_notes without a cursor to restart the list.`,
          );
        }
        kvCursor = cursor.slice(prefix.length);
      }

      let page: KVNamespaceListResult<unknown>;
      try {
        const prefix = sort === "newest" ? newestIndexPrefix : oldestIndexPrefix;
        page = await notesBinding.list({ prefix, limit, ...(kvCursor ? { cursor: kvCursor } : {}) });
      } catch {
        return toolError(
          "Notes could not be listed from storage. Retry list_notes; if you were continuing a page, call it without a cursor to restart.",
        );
      }

      try {
        const notes = (
          await Promise.all(
            page.keys.map(async ({ name }) => {
              const id = name.slice(name.lastIndexOf(":") + 1);
              return readNote(id);
            }),
          )
        ).filter((note): note is Note => note !== null);

        const structuredContent = {
          notes: notes.map(({ id, title, tags, createdAt, updatedAt }) => ({
            id,
            title,
            tags,
            createdAt,
            updatedAt,
          })),
          nextCursor: page.list_complete ? null : `${cursorPrefix(sort)}${page.cursor}`,
        };
        const more = structuredContent.nextCursor !== null;
        return {
          content: resultContent(
            `Found ${notes.length} note${notes.length === 1 ? "" : "s"}. ${more ? "More notes are available." : "There are no more notes."}`,
            structuredContent,
          ),
          structuredContent,
        };
      } catch {
        return toolError("The note details could not be read from storage. Retry list_notes to load this page again.");
      }
    },
  );

  server.registerTool(
    "get_note",
    {
      description:
        "Get one Stockroom account note by its note ID, including the full body and tags. Use this after list_notes when you need a note's complete details.",
      outputSchema: noteOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: { id: noteIdSchema },
    },
    async ({ id }) => {
      try {
        const note = await readNote(id);
        if (!note) return toolError(`No note was found with ID ${id}. Use list_notes to find a valid note ID.`);
        return {
          content: resultContent(`Retrieved note "${note.title}" (${note.id}).`, note),
          structuredContent: note,
        };
      } catch {
        return toolError(`The note could not be read from storage. Retry get_note with ID ${id}.`);
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      description:
        "Create a Stockroom account note for a sales-rep interaction or follow-up. Returns the new note ID; use get_note to retrieve the full note later.",
      outputSchema: noteOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        title: z.string().trim().min(1).max(120).describe("Short note title, 1 to 120 characters."),
        body: z.string().trim().min(1).max(2000).describe("Note details, 1 to 2,000 characters."),
        tags: z
          .array(z.string().trim().min(1).max(40))
          .max(10)
          .default([])
          .describe("Up to 10 short labels, each 1 to 40 characters; defaults to no tags."),
      },
    },
    async ({ title, body, tags }) => {
      const now = new Date().toISOString();
      const note: Note = {
        id: `note_${crypto.randomUUID()}`,
        title,
        body,
        tags,
        createdAt: now,
        updatedAt: now,
      };
      const [newestKey, oldestKey] = noteIndexKeys(note);

      try {
        await notesBinding.put(noteKey(note.id), JSON.stringify(note));
        const indexWrites = await Promise.allSettled([
          notesBinding.put(newestKey, note.id),
          notesBinding.put(oldestKey, note.id),
        ]);
        if (indexWrites.some((result) => result.status === "rejected")) {
          throw new Error("Note index write failed");
        }
        return {
          content: resultContent(`Created note "${note.title}" with ID ${note.id}.`, note),
          structuredContent: note,
        };
      } catch {
        await Promise.allSettled([
          notesBinding.delete(noteKey(note.id)),
          notesBinding.delete(newestKey),
          notesBinding.delete(oldestKey),
        ]);
        return toolError(
          "The note could not be confirmed as saved. Use list_notes to check for it before trying to create it again.",
        );
      }
    },
  );

  server.registerTool(
    "delete_note",
    {
      description:
        "Delete one existing Stockroom account note by its note ID. Use this only when the user asks to remove that specific note; use list_notes to find its ID if needed.",
      outputSchema: { id: z.string(), deleted: z.literal(true) },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: { id: noteIdSchema },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await readNote(id);
      } catch {
        return toolError(`Could not check note ${id} in storage. Retry delete_note after checking the note with get_note.`);
      }
      if (!note) return toolError(`No note was found with ID ${id}; nothing was deleted. Use list_notes to find a valid note ID.`);

      const [newestKey, oldestKey] = noteIndexKeys(note);
      try {
        await notesBinding.delete(newestKey);
        await notesBinding.delete(oldestKey);
        await notesBinding.delete(noteKey(id));
        return {
          content: resultContent(`Deleted note ${id}.`, { id, deleted: true }),
          structuredContent: { id, deleted: true },
        };
      } catch {
        await Promise.allSettled([
          notesBinding.put(noteKey(id), JSON.stringify(note)),
          notesBinding.put(newestKey, note.id),
          notesBinding.put(oldestKey, note.id),
        ]);
        return toolError(
          `The deletion of note ${id} could not be confirmed. Use get_note to check whether it still exists before trying again.`,
        );
      }
    },
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    notesBinding = env.NOTES;
    return handler(request, env, ctx);
  },
};
