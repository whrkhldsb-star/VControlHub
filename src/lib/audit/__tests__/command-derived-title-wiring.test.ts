// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isCommandDerivedTitle } from "@/lib/audit/command-title";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("R10 Part A & Part B regression tests", () => {
  // command-derived title redaction across non-audit views
  describe("A-P2-5 — command-derived titles withheld when body is hidden", () => {
    it("detects first-line command-derived titles and preserves operator-written titles", () => {
      expect(isCommandDerivedTitle("mysql -uroot -pS3cr3t -e 'SELECT 1'", "mysql -uroot -pS3cr3t -e 'SELECT 1'\necho done")).toBe(true);
      expect(isCommandDerivedTitle("Restart database", "mysql -uroot -pS3cr3t -e 'SELECT 1'")).toBe(false);
    });

    it("wires isCommandDerivedTitle into command list/detail, dashboard, operation tasks, and ticket timeline", () => {
      for (const file of [
        "src/lib/command/request-view.ts",
        "src/lib/command/submission-record.ts",
        "src/components/dashboard/dashboard-content.tsx",
        "src/lib/operation-task/list-projection.ts",
        "src/lib/ticket/timeline.ts",
      ]) {
        expect(readText(file), file).toContain("isCommandDerivedTitle");
      }
    });
  });
});
