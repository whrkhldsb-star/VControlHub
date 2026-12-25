import { describe, expect, it } from "vitest";

import { buildLineDiff, highlightLine } from "../syntax-highlighter";
import { highlightSearchTerm } from "../text-preview-highlight";

/** What the preview shows as text: the line with every tag stripped. */
function visible(html: string) {
  const element = document.createElement("div");
  element.innerHTML = html;
  return element.textContent;
}

/**
 * Highlighting must not change the text of the line. Rules ran over the
 * HTML built so far: the keyword rule matched the comment span's "class"
 * attribute, and searching for "class" did too, so markup leaked into the
 * visible text.
 */
describe("preview highlighting keeps the line's text", () => {
  it.each([
    ["typescript", "// ordinary note"],
    ["python", "# ordinary note"],
    ["json", '  "name"  :  "<&> &amp;"'],
    ["css", ".card{"],
    ["typescript", "let x = '39 &amp;';"],
    ["typescript", "const value = 1; // class of its own"],
    ["python", "class Repo:  # the class"],
  ])("%s: %s", (lang, line) => {
    expect(visible(highlightLine(line, lang))).toBe(line);
  });

  it("searches the text, not the tags", () => {
    const html = highlightLine("const value = 1;", "typescript");
    expect(visible(highlightSearchTerm(html, "class"))).toBe("const value = 1;");
    const entity = highlightSearchTerm(highlightLine("<", "text"), "lt");
    expect(entity).not.toContain("<mark");
    expect(visible(entity)).toBe("<");
    const hit = highlightSearchTerm(highlightLine("class Repo {}", "typescript"), "class");
    expect(visible(hit)).toBe("class Repo {}");
    expect(hit).toContain("<mark");
  });
});

describe("what a change is compared with", () => {
  const file = (...lines: string[]) => lines.join("\n");

  it("names the one line that was inserted or removed, not every line below it", () => {
    const before = file("user www;", "events {}", "http {", "}");
    const after = file("user www;", "events {}", "worker_processes 4;", "http {", "}");
    expect(buildLineDiff(before, after)).toEqual([{ line: 3, before: "", after: "worker_processes 4;", kind: "added" }]);
    expect(buildLineDiff(after, before)).toEqual([{ line: 3, before: "worker_processes 4;", after: "", kind: "removed" }]);
  });

  it("pairs the lines between the first and the last change", () => {
    expect(buildLineDiff(file("a", "b", "c", "d"), file("a", "B", "c", "D", "e"))).toEqual([
      { line: 2, before: "b", after: "B", kind: "changed" },
      { line: 4, before: "d", after: "D", kind: "changed" },
      { line: 5, before: "", after: "e", kind: "added" },
    ]);
    expect(buildLineDiff(file("a", "a"), file("a", "a", "a"))).toEqual([{ line: 3, before: "", after: "a", kind: "added" }]);
    expect(buildLineDiff("same", "same")).toEqual([]);
  });
});
