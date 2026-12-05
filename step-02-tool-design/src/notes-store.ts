// All access to the notes in Workers KV lives in this file. The tools never
// build a key or call KV themselves, so there is one place to change when
// notes become per-user and per-company in step 4.
import { z } from "zod";

// --- Schemas ----------------------------------------------------------------
// One schema per field gives us the TypeScript type, the runtime check and
// (through the tools) the JSON Schema the model reads.

// Note: in the installed Zod (4.6.7), max() counts Unicode code points, not
// UTF-16 code units like `string.length`. A single emoji such as 😀 counts as 1
// here, although its `.length` is 2.
export const noteTitleSchema = z
  .string()
  .trim()
  .min(1, "title must not be empty")
  .max(100, "title must be at most 100 characters");

export const noteBodySchema = z
  .string()
  .trim()
  .min(1, "body must not be empty")
  .max(2000, "body must be at most 2000 characters");

export const noteKindSchema = z.enum(["call", "meeting", "task", "other"]);

// The strict pattern means a caller can never smuggle in a different key.
export const noteIdSchema = z
  .string()
  .regex(/^note_\d{13}_[0-9a-f]{4}$/, "id must look like note_1234567890123_ab12 (use list_notes to find ids)");

export const newNoteSchema = z.object({
  title: noteTitleSchema,
  body: noteBodySchema,
  kind: noteKindSchema,
});

// What KV list() hands back for each note without reading its value. KV allows
// at most 1024 bytes of metadata, so the body is deliberately left out.
const noteMetadataSchema = z.object({
  title: noteTitleSchema,
  kind: noteKindSchema,
  createdAt: z.iso.datetime(),
});

export const noteSummarySchema = noteMetadataSchema.extend({ id: noteIdSchema });
export const noteSchema = noteSummarySchema.extend({ body: noteBodySchema });

export type NewNote = z.infer<typeof newNoteSchema>;
export type NoteSummary = z.infer<typeof noteSummarySchema>;
export type Note = z.infer<typeof noteSchema>;

export type NotesPage = {
  notes: NoteSummary[];
  /** Number of notes on this page, not the total number of notes. */
  count: number;
  hasMore: boolean;
  nextCursor?: string;
};

// --- Keys -------------------------------------------------------------------

const KEY_PREFIX = "notes:";

// The largest 13-digit number. Subtracting the current time from it gives a
// number that gets smaller as time passes.
const MAX_TIMESTAMP = 9_999_999_999_999;

const keyFor = (id: string) => `${KEY_PREFIX}${id}`;

// KV lists keys in lexicographic (string) order and cannot sort in reverse. So
// we put the reversed time first: a newer note gets a smaller string and is
// listed first. The zero padding matters, because as strings "9" sorts after
// "10", while "09" sorts before it.
function createId(timestamp: number): string {
  const reversed = String(MAX_TIMESTAMP - timestamp).padStart(13, "0");
  // Two random bytes keep notes made in the same millisecond apart.
  const random = Array.from(crypto.getRandomValues(new Uint8Array(2)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `note_${reversed}_${random}`;
}

// --- Store ------------------------------------------------------------------

// Only the four KV operations we use. A real KVNamespace fits this shape, and a
// test can pass a small fake instead.
export type NotesKv = {
  get(key: string, type: "json"): Promise<unknown>;
  put(key: string, value: string, options?: { metadata?: unknown }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; limit: number; cursor?: string }): Promise<
    | { list_complete: false; cursor: string; keys: { name: string; metadata?: unknown }[] }
    | { list_complete: true; keys: { name: string; metadata?: unknown }[] }
  >;
};

export function createNotesStore(kv: NotesKv, now: () => number = Date.now) {
  async function getNote(id: string): Promise<Note | null> {
    if (!noteIdSchema.safeParse(id).success) return null;
    const stored = await kv.get(keyFor(id), "json");
    if (stored === null) return null;
    // Check what comes out of storage instead of trusting its shape.
    return noteSchema.parse(stored);
  }

  return {
    getNote,

    async createNote(input: NewNote): Promise<Note> {
      // Parsed here too, so the store can never write an oversized note.
      const { title, body, kind } = newNoteSchema.parse(input);
      const timestamp = now();
      const id = createId(timestamp);
      const createdAt = new Date(timestamp).toISOString();
      const note: Note = { id, title, body, kind, createdAt };
      await kv.put(keyFor(id), JSON.stringify(note), {
        metadata: { title, kind, createdAt },
      });
      return note;
    },

    async listNotes(options: { limit: number; cursor?: string }): Promise<NotesPage> {
      const result = await kv.list({
        prefix: KEY_PREFIX,
        limit: options.limit,
        cursor: options.cursor,
      });

      const notes: NoteSummary[] = [];
      for (const key of result.keys) {
        const metadata = noteMetadataSchema.safeParse(key.metadata);
        // A key without valid metadata was not written by this store: skip it
        // rather than failing the whole page.
        if (metadata.success) {
          notes.push({ id: key.name.slice(KEY_PREFIX.length), ...metadata.data });
        }
      }

      // Only KV knows whether there is more. A page can be short, or even
      // empty, and still have a next page (for example after deletions), so
      // the number of notes tells us nothing.
      if (result.list_complete) {
        return { notes, count: notes.length, hasMore: false };
      }
      return { notes, count: notes.length, hasMore: true, nextCursor: result.cursor };
    },

    /** Returns the deleted note, or null when there was nothing to delete. */
    async deleteNote(id: string): Promise<Note | null> {
      const note = await getNote(id);
      if (note === null) return null;
      await kv.delete(keyFor(id));
      return note;
    },
  };
}

export type NotesStore = ReturnType<typeof createNotesStore>;
