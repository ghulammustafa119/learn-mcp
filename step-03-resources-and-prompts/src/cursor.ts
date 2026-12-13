// Shared by list_notes and resources/list.
import { z } from "zod";

// KV cursors are opaque, and local KV answers a made-up cursor with an empty
// list instead of an error. We mark our own cursors so that an invented value
// is rejected with a helpful message.
export const CURSOR_PREFIX = "c_";

export const cursorSchemaWith = (help: string) =>
  z.string({ error: help }).min(1, help).max(512, help).regex(/^c_./, help);
