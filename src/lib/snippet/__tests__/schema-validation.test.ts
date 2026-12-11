import { describe, expect, it } from "vitest";
import {
  createSnippetSchema,
  updateSnippetSchema,
} from "../schema";

describe("createSnippetSchema", () => {
  it("合法 payload 通过", () => {
    const out = createSnippetSchema.parse({
      title: "  hello ",
      content: "code",
      tags: ["a", "b"],
    });
    expect(out.title).toBe("hello"); // trimmed
    expect(out.tags).toEqual(["a", "b"]);
  });

  it("空 title 拒绝", () => {
    expect(() => createSnippetSchema.parse({ title: "  ", content: "x" })).toThrow();
  });

  it("title 超过 120 拒绝", () => {
    expect(() =>
      createSnippetSchema.parse({ title: "x".repeat(121), content: "x" }),
    ).toThrow();
  });

  it("tags 超过 20 拒绝", () => {
    expect(() =>
      createSnippetSchema.parse({
        title: "t",
        content: "c",
        tags: Array.from({ length: 21 }, () => "x"),
      }),
    ).toThrow();
  });
});

describe("updateSnippetSchema", () => {
  it("至少一个更新字段", () => {
    expect(() => updateSnippetSchema.parse({ id: "x" })).toThrow();
  });

  it("只改 title 合法", () => {
    const out = updateSnippetSchema.parse({ id: "x", title: "new" });
    expect(out).toEqual({ id: "x", title: "new" });
  });
});
