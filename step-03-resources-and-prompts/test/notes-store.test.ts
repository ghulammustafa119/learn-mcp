import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createNotesStore,
  noteBodySchema,
  noteKindSchema,
  noteTitleSchema,
  type NotesKv,
} from "../src/notes-store";

// A fixed starting time, moved by hand, so ids and ordering never depend on how
// fast the test machine is.
const START = Date.UTC(2026, 0, 1);
let time = START;
const clock = () => time;
const store = createNotesStore(env.NOTES, clock);

const newNote = (title: string) => ({ title, body: "body text", kind: "other" as const });

// Creates notes one second apart and returns them oldest first.
async function createMany(count: number) {
  const created = [];
  for (let i = 0; i < count; i++) {
    time = START + i * 1000;
    created.push(await store.createNote(newNote(`Note ${i}`)));
  }
  return created;
}

beforeEach(async () => {
  time = START;
  // Start every test with an empty local KV, whatever ran before it.
  const existing = await env.NOTES.list();
  await Promise.all(existing.keys.map((key) => env.NOTES.delete(key.name)));
});

describe("createNote and getNote", () => {
  it("stores a note and reads it back", async () => {
    const note = await store.createNote({
      title: "  Ali, Karachi Foods  ",
      body: "Wants a price list on Friday.",
      kind: "call",
    });

    expect(note.id).toMatch(/^note_\d{13}_[0-9a-f]{4}$/);
    expect(note.title).toBe("Ali, Karachi Foods");
    expect(note.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(await store.getNote(note.id)).toEqual(note);
  });

  it("builds the id from the reversed timestamp and uses the notes: prefix", async () => {
    const note = await store.createNote(newNote("Key check"));
    const reversed = String(9_999_999_999_999 - START).padStart(13, "0");

    expect(note.id.startsWith(`note_${reversed}_`)).toBe(true);
    const keys = (await env.NOTES.list()).keys.map((key) => key.name);
    expect(keys).toEqual([`notes:${note.id}`]);
  });

  it("writes nothing when the input is invalid", async () => {
    await expect(store.createNote(newNote("a".repeat(101)))).rejects.toThrow(
      "title must be at most 100 characters",
    );
    expect((await env.NOTES.list()).keys).toEqual([]);
  });
});

describe("ordering", () => {
  it("lists the newest note first", async () => {
    const [first, second, third] = await createMany(3);
    const page = await store.listNotes({ limit: 10 });

    expect(page.notes.map((note) => note.id)).toEqual([third.id, second.id, first.id]);
  });

  it("keeps the order when the reversed number gains a digit (zero padding)", async () => {
    // These two times give the reversed numbers 10 and 9.
    time = 9_999_999_999_999 - 10;
    const older = await store.createNote(newNote("older"));
    time = 9_999_999_999_999 - 9;
    const newer = await store.createNote(newNote("newer"));

    const page = await store.listNotes({ limit: 10 });
    expect(page.notes.map((note) => note.id)).toEqual([newer.id, older.id]);
  });
});

describe("pagination", () => {
  it("walks 25 notes in pages of 10 without losing or repeating any", async () => {
    const created = await createMany(25);

    const first = await store.listNotes({ limit: 10 });
    const second = await store.listNotes({ limit: 10, cursor: first.nextCursor });
    const third = await store.listNotes({ limit: 10, cursor: second.nextCursor });

    expect([first.count, second.count, third.count]).toEqual([10, 10, 5]);
    expect([first.hasMore, second.hasMore, third.hasMore]).toEqual([true, true, false]);
    expect(third.nextCursor).toBeUndefined();
    const ids = [...first.notes, ...second.notes, ...third.notes].map((note) => note.id);
    expect(ids).toEqual(created.map((note) => note.id).reverse());
  });

  it("reports an empty list as complete", async () => {
    expect(await store.listNotes({ limit: 10 })).toEqual({ notes: [], count: 0, hasMore: false });
  });

  // Real local KV does not produce short pages on demand, so these use a fake.
  type ListResult = Awaited<ReturnType<NotesKv["list"]>>;

  function storeListing(result: ListResult) {
    const calls: Parameters<NotesKv["list"]>[0][] = [];
    const fake: NotesKv = {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
      list: async (options) => {
        calls.push(options);
        return result;
      },
    };
    return { calls, store: createNotesStore(fake, clock) };
  }

  const key = {
    name: "notes:note_0000000000001_abcd",
    metadata: { title: "Only one", kind: "other", createdAt: "2026-01-01T00:00:00.000Z" },
  };

  it("keeps hasMore and the cursor for an empty page that is not complete", async () => {
    const { store, calls } = storeListing({ list_complete: false, cursor: "next", keys: [] });
    const page = await store.listNotes({ limit: 10, cursor: "previous" });

    expect(page).toEqual({ notes: [], count: 0, hasMore: true, nextCursor: "next" });
    expect(calls).toEqual([{ prefix: "notes:", limit: 10, cursor: "previous" }]);
  });

  it("keeps hasMore for a short page that is not complete", async () => {
    const { store } = storeListing({ list_complete: false, cursor: "next", keys: [key] });
    const page = await store.listNotes({ limit: 10 });

    expect(page.count).toBe(1);
    expect(page.hasMore).toBe(true);
  });

  it("says there is no more for a full page that is complete", async () => {
    const { store } = storeListing({ list_complete: true, keys: [key] });
    const page = await store.listNotes({ limit: 1 });

    expect(page.count).toBe(1);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeUndefined();
  });
});

describe("deleteNote and unknown ids", () => {
  it("deletes a note once, then reports nothing to delete", async () => {
    const note = await store.createNote(newNote("Delete me"));

    expect(await store.deleteNote(note.id)).toEqual(note);
    expect(await store.getNote(note.id)).toBeNull();
    expect(await store.deleteNote(note.id)).toBeNull();
  });

  it("returns null for a well formed id that does not exist", async () => {
    expect(await store.getNote("note_0000000000000_0000")).toBeNull();
  });

  it("never touches KV for a badly formed id", async () => {
    const fail = async () => {
      throw new Error("KV must not be called");
    };
    const guarded = createNotesStore({ get: fail, put: fail, delete: fail, list: fail }, clock);

    for (const id of ["", "abc", "../secret", "note_123_abcd", "note_0000000000000_ABCD"]) {
      expect(await guarded.getNote(id)).toBeNull();
      expect(await guarded.deleteNote(id)).toBeNull();
    }
  });
});

describe("damaged stored data", () => {
  const id = "note_0000000000000_0000";
  const note = { id, title: "t", body: "b", kind: "other", createdAt: "2026-01-01T00:00:00.000Z" };

  it.each([
    "not json {",
    "null",
    JSON.stringify({ title: "only a title" }),
    // A valid note stored under another note's key.
    JSON.stringify({ ...note, id: "note_0000000000000_1111" }),
  ])("getNote reports it without throwing, and deleteNote keeps it (case %#)", async (stored) => {
    await env.NOTES.put(`notes:${id}`, stored);

    expect(await store.getNote(id)).toBe("corrupt");
    expect(await store.deleteNote(id)).toBe("corrupt");
    expect(await env.NOTES.get(`notes:${id}`)).toBe(stored);
  });

  it("listNotes leaves out bad ids and bad metadata, and counts them", async () => {
    const metadata = { title: "t", kind: "other", createdAt: "2026-01-01T00:00:00.000Z" };
    await env.NOTES.put(`notes:${id}`, JSON.stringify(note), { metadata });
    await env.NOTES.put("notes:not-an-id", "x", { metadata });
    await env.NOTES.put("notes:note_0000000000000_2222", "x");

    const page = await store.listNotes({ limit: 10 });
    expect(page.notes.map((summary) => summary.id)).toEqual([id]);
    expect(page.count).toBe(1);
    expect(page.skipped).toBe(2);
  });
});

describe("input limits", () => {
  it("accepts a title of 100 emoji and rejects 101", () => {
    // The limit counts code points, like maxLength in JSON Schema. Each of
    // these emoji is one code point, although it is two UTF-16 code units.
    expect("😀".repeat(100).length).toBe(200);
    expect(noteTitleSchema.safeParse("😀".repeat(100)).success).toBe(true);
    expect(noteTitleSchema.safeParse("😀".repeat(101)).success).toBe(false);
  });

  it("accepts 100 characters and rejects 101, empty or only spaces", () => {
    expect(noteTitleSchema.safeParse("a".repeat(100)).success).toBe(true);
    for (const title of ["a".repeat(101), "", "   "]) {
      expect(noteTitleSchema.safeParse(title).success).toBe(false);
    }
  });

  it("limits the body to 2000 characters and the kind to the listed values", () => {
    expect(noteBodySchema.safeParse("a".repeat(2000)).success).toBe(true);
    expect(noteBodySchema.safeParse("a".repeat(2001)).success).toBe(false);
    expect(noteKindSchema.safeParse("email").success).toBe(false);
  });
});

describe("KV metadata size (limit: 1024 bytes)", () => {
  const bytes = (text: string) => new TextEncoder().encode(text).length;

  it.each([
    { script: "CJK", character: "漢", titleBytes: 300 },
    { script: "Urdu", character: "ب", titleBytes: 200 },
    // Four bytes each: the largest title made of printable characters.
    { script: "emoji", character: "😀", titleBytes: 400 },
  ])("stays under the limit with a 100 character $script title", async ({ character, titleBytes }) => {
    const title = character.repeat(100);
    expect(bytes(title)).toBe(titleBytes);

    // "meeting" is the longest kind, so every other field is at its largest.
    await store.createNote({ title, body: "b", kind: "meeting" });
    const [stored] = (await env.NOTES.list()).keys;

    // Measure the whole metadata object, not only the title.
    expect(stored.metadata).toEqual({ title, kind: "meeting", createdAt: "2026-01-01T00:00:00.000Z" });
    expect(bytes(JSON.stringify(stored.metadata))).toBeLessThan(1024);
    expect((await store.listNotes({ limit: 1 })).notes[0].title).toBe(title);
  });

  it("stays under the limit when JSON has to escape every character", async () => {
    // A control character becomes six bytes (\u0001) in JSON: the worst case.
    await store.createNote(newNote("\u0001".repeat(100)));
    const [stored] = (await env.NOTES.list()).keys;

    expect(bytes(JSON.stringify(stored.metadata))).toBeLessThan(1024);
  });
});
