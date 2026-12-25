import { describe, expect, it } from "vitest";
import { createSnippetSchema, listSnippetsQuerySchema } from "@/lib/snippet/schema";

describe("R13 deep remediation regressions", () => {
  it("enforces schema bounds on snippet content, tags, and query filters", () => {
    expect(
      createSnippetSchema.safeParse({
        title: "ok",
        content: "x".repeat(200_001),
      }).success,
    ).toBe(false);
    expect(
      createSnippetSchema.safeParse({
        title: "ok",
        content: "echo hi",
        tags: ["t".repeat(41)],
      }).success,
    ).toBe(false);
    expect(listSnippetsQuerySchema.safeParse({ q: "a".repeat(121) }).success).toBe(false);
  });
});
