import { describe, expect, it } from "vitest";
import { createUnifiedDiff } from "../unified-diff";

describe("createUnifiedDiff", () => {
  it("computes unified hunks with exact added and removed counts", () => {
    const before = "server {\n  listen 80;\n  server_name old.example.com;\n}\n";
    const after = "server {\n  listen 80;\n  server_name new.example.com;\n  client_max_body_size 16m;\n}\n";
    const result = createUnifiedDiff(before, after, { path: "/etc/nginx/conf.d/app.conf" });

    expect(result.binary).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.removed).toBe(1);
    expect(result.added).toBe(2);
    expect(result.diff).toContain("--- a/etc/nginx/conf.d/app.conf");
    expect(result.diff).toContain("+++ b/etc/nginx/conf.d/app.conf");
    expect(result.diff).toContain("-  server_name old.example.com;");
    expect(result.diff).toContain("+  server_name new.example.com;");
    expect(result.diff).toContain("+  client_max_body_size 16m;");
  });

  it("handles brand-new files from empty before text", () => {
    const result = createUnifiedDiff("", "line1\nline2\n", { path: "/etc/app/new.conf" });
    expect(result.binary).toBe(false);
    expect(result.added).toBe(2);
    expect(result.removed).toBe(0);
    expect(result.diff).toContain("--- /dev/null");
    expect(result.diff).toContain("+line1");
    expect(result.diff).toContain("+line2");
  });

  it("returns empty diff for identical content", () => {
    const result = createUnifiedDiff("same\n", "same\n", { path: "/etc/a.conf" });
    expect(result).toEqual({ diff: "", truncated: false, added: 0, removed: 0, binary: false });
  });

  it("flags newline-only edits when normalized lines are identical", () => {
    const crlf = createUnifiedDiff("line1\r\nline2\r\n", "line1\nline2\n", { path: "/etc/a.conf" });
    expect(crlf).toEqual({ diff: "", truncated: false, added: 0, removed: 0, binary: false, newlineOnly: true });
    const trailing = createUnifiedDiff("line1", "line1\n", { path: "/etc/a.conf" });
    expect(trailing.newlineOnly).toBe(true);
  });

  it("flags binary content containing NUL bytes without rendering raw bytes", () => {
    const result = createUnifiedDiff("abc\0def", "abc", { path: "/etc/bin.dat" });
    expect(result.binary).toBe(true);
    expect(result.diff).toBe("");
  });

  it("truncates output cleanly when maxLines or maxBytes is exceeded", () => {
    const before = Array.from({ length: 120 }, (_, i) => `old-line-${i}`).join("\n") + "\n";
    const after = Array.from({ length: 120 }, (_, i) => `new-line-${i}`).join("\n") + "\n";
    const result = createUnifiedDiff(before, after, {
      path: "/etc/large.conf",
      maxLines: 20,
      maxBytes: 2048,
    });
    expect(result.binary).toBe(false);
    expect(result.truncated).toBe(true);
    expect(result.diff.split("\n").length).toBeLessThanOrEqual(20);
  });
});
