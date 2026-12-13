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
// Every message names the problem and the next step, because the model reads it
// and decides what to do. None of them repeats the value that was sent.
export const noteTitleSchema = z
  .string({ error: "title is required text: send a short title and try again" })
  .trim()
  .min(1, "title must not be empty: send a short title and try again")
  .max(100, "title must be at most 100 characters: shorten it and try again");

export const noteBodySchema = z
  .string({ error: "body is required text: send the note text and try again" })
  .trim()
  .min(1, "body must not be empty: send the note text and try again")
  .max(2000, "body must be at most 2000 characters: shorten it or split it into two notes");

export const noteKindSchema = z.enum(["call", "meeting", "task", "other"], {
  error: "kind must be call, meeting, task or other: pick one or leave it out",
});

// Optional labels. A strict format and small limits keep them safe to show and
// cheap to store in KV metadata. A wrong tag is rejected, never rewritten.
const TAG_HELP =
  "each tag must be 1 to 20 characters of a-z, 0-9 or -, not starting or ending with -: fix the tag and try again";

export const tagSchema = z
  .string({ error: TAG_HELP })
  .regex(/^[a-z0-9]([a-z0-9-]{0,18}[a-z0-9])?$/, TAG_HELP);

export const tagsSchema = z
  .array(tagSchema, { error: "tags must be a list of short words: send a list or leave it out" })
  .max(5, "a note takes at most 5 tags: remove some and try again")
  .refine((tags) => new Set(tags).size === tags.length, "tags must not repeat: remove the duplicate");

const ID_HELP = "id must look like note_1234567890123_ab12: use list_notes to find ids";

// The strict pattern means a caller can never smuggle in a different key.
export const noteIdSchema = z
  .string({ error: ID_HELP })
  .regex(/^note_\d{13}_[0-9a-f]{4}$/, ID_HELP);

export const newNoteSchema = z.object({
  title: noteTitleSchema,
  body: noteBodySchema,
  kind: noteKindSchema,
  tags: tagsSchema.optional(),
});

// What KV list() hands back for each note without reading its value. KV allows
// at most 1024 bytes of metadata, so the body is deliberately left out.
const noteMetadataSchema = z.object({
  title: noteTitleSchema,
  kind: noteKindSchema,
  createdAt: z.iso.datetime(),
  // Optional, so notes saved before tags existed still read as they are.
  tags: tagsSchema.optional(),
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
  /** Stored entries left out of this page because they could not be read. */
  skipped?: number;
};

/** The stored data for an id exists but is not a valid note. */
export const CORRUPT = "corrupt";

export type NoteLookup = Note | typeof CORRUPT | null;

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
  get(key: string, type: "text"): Promise<string | null>;
  put(key: string, value: string, options?: { metadata?: unknown }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; limit: number; cursor?: string }): Promise<
    | { list_complete: false; cursor: string; keys: { name: string; metadata?: unknown }[] }
    | { list_complete: true; keys: { name: string; metadata?: unknown }[] }
  >;
};

// Checks what comes out of storage instead of trusting it. Returns null when
// the text is not JSON, is not a note, or claims to be a different note.
function parseStoredNote(text: string, id: string): Note | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const note = noteSchema.safeParse(value);
  return note.success && note.data.id === id ? note.data : null;
}

export function createNotesStore(kv: NotesKv, now: () => number = Date.now) {
  // A failing KV call still throws: that is an outage, which the tools report.
  async function getNote(id: string): Promise<NoteLookup> {
    if (!noteIdSchema.safeParse(id).success) return null;
    // Read as text, so that broken JSON is told apart from a KV failure.
    const stored = await kv.get(keyFor(id), "text");
    if (stored === null) return null;
    return parseStoredNote(stored, id) ?? CORRUPT;
  }

  return {
    getNote,

    async createNote(input: NewNote): Promise<Note> {
      // Parsed here too, so the store can never write an oversized note.
      const { title, body, kind, tags } = newNoteSchema.parse(input);
      const timestamp = now();
      const id = createId(timestamp);
      const createdAt = new Date(timestamp).toISOString();
      // A note without tags is stored without the field.
      const labels = tags?.length ? { tags } : {};
      const note: Note = { id, title, body, kind, createdAt, ...labels };
      await kv.put(keyFor(id), JSON.stringify(note), {
        metadata: { title, kind, createdAt, ...labels },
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
        // Both the id in the key name and the metadata must be valid. An entry
        // that fails was not written by this store: leave it out rather than
        // failing the whole page.
        const summary = noteSummarySchema.safeParse({
          ...(key.metadata as object | undefined),
          id: key.name.slice(KEY_PREFIX.length),
        });
        if (summary.success) notes.push(summary.data);
      }
      const skipped = result.keys.length - notes.length;

      // Only KV knows whether there is more. A page can be short, or even
      // empty, and still have a next page (for example after deletions), so
      // the number of notes tells us nothing.
      return {
        notes,
        count: notes.length,
        ...(result.list_complete
          ? { hasMore: false }
          : { hasMore: true, nextCursor: result.cursor }),
        ...(skipped > 0 ? { skipped } : {}),
      };
    },

    /**
     * Returns the deleted note, or null when there was nothing to delete.
     * Damaged data is reported and left in place for the owner to inspect.
     */
    async deleteNote(id: string): Promise<NoteLookup> {
      const note = await getNote(id);
      if (note === null || note === CORRUPT) return note;
      await kv.delete(keyFor(id));
      return note;
    },
  };
}

export type NotesStore = ReturnType<typeof createNotesStore>;
