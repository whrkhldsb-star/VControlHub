import type { z } from "zod";
import { ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { containsNul } from "@/lib/text/strip-nul";

const PREFIX = "v1.";

export function encodePageCursor(keys: object) {
  return PREFIX + Buffer.from(JSON.stringify(keys)).toString("base64url");
}

/**
 * The boundary keys of a cursor this module encoded. Anything else (an unreadable value, or the bare row id that pages
 * of earlier releases sent) is refused: the caller opens the list from its first page again.
 */
export function readPageCursor<T>(value: string | undefined, schema: z.ZodType<T>): T | undefined {
  if (value === undefined) return undefined;
  if (value.startsWith(PREFIX)) {
    try {
      const keys: unknown = JSON.parse(Buffer.from(value.slice(PREFIX.length), "base64url").toString("utf8"));
      const parsed = schema.safeParse(keys);
      if (parsed.success && !containsNul(keys)) return parsed.data;
    } catch {
      // Not a cursor of this module: refused below.
    }
  }
  throw new ValidationError(apiCopy("apiCopy.validation.cursor.invalid"), { field: "cursor" });
}

/** Seek a descending (createdAt, id) listing even if its previous last row was removed. */
export function createdBeforeCursor(cursor: string) {
  const match = /^(\d{1,16})\.(.{1,256})$/.exec(cursor);
  const createdAt = new Date(Number(match?.[1]));
  if (!match || containsNul(cursor) || !Number.isFinite(createdAt.getTime())) return { id: { in: [] } };
  return { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: match[2] } }] };
}
