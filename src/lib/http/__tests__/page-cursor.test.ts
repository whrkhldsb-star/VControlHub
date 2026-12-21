import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { encodePageCursor, readPageCursor } from "../page-cursor";

const key = z.object({ id: z.string(), name: z.string() });

describe("page cursors", () => {
  it("reads back the keys it encoded", () => {
    expect(readPageCursor(encodePageCursor({ id: "a", name: "web" }), key)).toEqual({ id: "a", name: "web" });
    expect(readPageCursor(undefined, key)).toBeUndefined();
  });

  it("refuses a bare row id, as pages of earlier releases sent it, and any unreadable cursor", () => {
    for (const value of ["cmabc123", "v1.not-json", encodePageCursor({ id: "a" }), "v1." + Buffer.from(JSON.stringify({ id: "a\0", name: "x" })).toString("base64url")]) {
      expect(() => readPageCursor(value, key)).toThrow(ValidationError);
      expect(() => readPageCursor(value, key)).toThrow(apiCopy("apiCopy.validation.cursor.invalid"));
    }
  });
});
