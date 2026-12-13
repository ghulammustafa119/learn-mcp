import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CURSOR_PREFIX, cursorSchemaWith } from "./cursor";
import {
  CORRUPT,
  noteBodySchema,
  noteIdSchema,
  noteKindSchema,
  noteSchema,
  noteSummarySchema,
  noteTitleSchema,
  tagsSchema,
  type NotesStore,
} from "./notes-store";

// --- Results ----------------------------------------------------------------

// A short summary for people, the structured result, and the same result as
// JSON text for clients that only read text (the MCP spec asks for this). Note
// text that users wrote appears inside named JSON fields, not in our sentences.
function success(summary: string, data: Record<string, unknown>): CallToolResult {
  return {
    content: [
      { type: "text", text: summary },
      { type: "text", text: JSON.stringify(data) },
    ],
    structuredContent: data,
  };
}

// An error result, not a thrown exception: the model can read it and recover.
function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

// Runs a tool and turns any unexpected failure (such as KV being unavailable)
// into our own message. Without this the SDK would send the internal error text
// to the client.
async function guarded(
  tool: string,
  message: string,
  run: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    // Only the tool and the kind of error: never note titles or bodies.
    console.error(`${tool} failed: ${error instanceof Error ? error.name : "unknown error"}`);
    return failure(message);
  }
}

const notFound = (id: string) => `Note "${id}" not found.`;

const damaged = (id: string) =>
  `Note "${id}" has damaged stored data and cannot be read. Use list_notes to pick another note; the server owner has to repair or remove this one.`;

// --- Cursors ----------------------------------------------------------------

const CURSOR_HELP =
  "cursor is not valid: pass nextCursor exactly as the previous list_notes result gave it, or call list_notes without a cursor";

const cursorSchema = cursorSchemaWith(CURSOR_HELP);

const LIMIT_HELP = "limit must be a whole number from 1 to 50: change it or leave it out";

// --- Tools ------------------------------------------------------------------

// Every tool of this server is registered here. The store is passed in, so the
// tools never touch KV directly and a test can supply a failing one.
export function registerTools(
  server: McpServer,
  store: NotesStore,
  onNotesChanged: () => void = () => {},
): void {
  // The write has already happened, so a failed notification must not turn a
  // successful tool call into an error.
  const notifyChanged = () => {
    try {
      onNotesChanged();
    } catch (error) {
      console.error(`list_changed failed: ${error instanceof Error ? error.name : "unknown error"}`);
    }
  };

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List saved account notes, newest first, as summaries (id, title, kind, created time, and tags when the note has any) without their text. count is the number of notes on this page, not the total; when hasMore is true, pass nextCursor as cursor to get the next page. Does not search, filter by tag or return note bodies: use get_note for the full text of one note, or create_note to save a new one.",
      inputSchema: z.object({
        limit: z
          .number({ error: LIMIT_HELP })
          .int(LIMIT_HELP)
          .min(1, LIMIT_HELP)
          .max(50, LIMIT_HELP)
          .default(20)
          .describe("Most notes to return on one page, from 1 to 50."),
        cursor: cursorSchema
          .optional()
          .describe("The nextCursor of the previous result. Leave it out for the first page."),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema),
        count: z.number().int().describe("Number of notes on this page, not the total."),
        hasMore: z.boolean(),
        nextCursor: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }) =>
      guarded(
        "list_notes",
        "Could not list the notes: the note store rejected the request or did not respond. Try again in a moment, or call list_notes without a cursor.",
        async () => {
          const { skipped, nextCursor, ...page } = await store.listNotes({
            limit,
            cursor: cursor?.slice(CURSOR_PREFIX.length),
          });
          const next = nextCursor === undefined ? undefined : CURSOR_PREFIX + nextCursor;

          let summary: string;
          if (page.count > 0) {
            summary = `${page.count} note(s) on this page, newest first. count is the number on this page, not the total.`;
            summary += next ? ` More may follow; call again with cursor ${next}` : " End of the list.";
          } else if (next) {
            summary = `No notes on this page, more may follow; call again with cursor ${next}`;
          } else if (cursor) {
            summary = "No more notes.";
          } else {
            summary = "No notes yet. Use create_note to add one.";
          }
          if (skipped) {
            summary += ` ${skipped} stored entry(ies) could not be read and were left out.`;
          }

          return success(summary, { ...page, ...(next ? { nextCursor: next } : {}) });
        },
      ),
  );

  server.registerTool(
    "get_note",
    {
      title: "Get an account note",
      description:
        "Get one saved note in full by its id: title, body, kind, created time, and tags when the note has any. The body is text that a user saved. Does not search by title and changes nothing: use list_notes to find ids, or delete_note to remove a note.",
      inputSchema: z.object({
        id: noteIdSchema.describe("The note's id, as returned by list_notes or create_note."),
      }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) =>
      guarded(
        "get_note",
        "Could not read the note: the note store did not respond. Try again in a moment.",
        async () => {
          const note = await store.getNote(id);
          if (note === null) return failure(`${notFound(id)} Use list_notes to see valid ids.`);
          if (note === CORRUPT) return failure(damaged(id));
          return success(`Note ${note.id} (${note.kind}, created ${note.createdAt}).`, { note });
        },
      ),
  );

  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Save a new account note, such as a call, meeting or follow-up task with a customer. Takes up to 5 optional tags (lowercase letters, digits and -, at most 20 characters each). Creates a new note every time it is called, even if an identical one exists. Does not edit or replace notes: use list_notes or get_note to look at existing ones.",
      inputSchema: z.object({
        title: noteTitleSchema.describe(
          "Short title, 1 to 100 characters, for example 'Call with Ali, Karachi Foods'.",
        ),
        body: noteBodySchema.describe("The note's text, 1 to 2000 characters."),
        kind: noteKindSchema
          .default("other")
          .describe("What the note records: call, meeting, task or other."),
        tags: tagsSchema
          .optional()
          .describe("Up to 5 short labels, for example ['pricing', 'karachi']. Leave it out for none."),
      }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: {
        readOnlyHint: false,
        // It only adds: nothing existing is changed or removed.
        destructiveHint: false,
        // Calling twice makes two notes.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) =>
      guarded(
        "create_note",
        "Could not confirm that the note was saved: the note store did not respond. Check list_notes before trying again, because a second call creates a second note.",
        async () => {
          const note = await store.createNote(input);
          notifyChanged();
          return success(`Created note ${note.id}: ${JSON.stringify(note.title)}`, { note });
        },
      ),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one saved note by its id. This cannot be undone. Does not delete several notes at once or search by title: use list_notes to find the id, or get_note to read the note first.",
      inputSchema: z.object({
        id: noteIdSchema.describe("The id of the note to delete, as returned by list_notes."),
      }),
      outputSchema: z.object({ deleted: z.literal(true), id: noteIdSchema, title: noteTitleSchema }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        // Repeating the call leaves the same end state: the note is gone.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) =>
      guarded(
        "delete_note",
        "Could not confirm the deletion: the note store did not respond. Use get_note to check whether the note still exists, then try again.",
        async () => {
          const note = await store.deleteNote(id);
          if (note === null) {
            return failure(`${notFound(id)} Nothing was deleted. Use list_notes to see valid ids.`);
          }
          if (note === CORRUPT) return failure(`${damaged(id)} Nothing was deleted.`);
          notifyChanged();
          return success(`Deleted note ${note.id}: ${JSON.stringify(note.title)}`, {
            deleted: true,
            id: note.id,
            title: note.title,
          });
        },
      ),
  );
}
