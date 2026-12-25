import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const text = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

describe("S4-13: the E2E password", () => {
  it("writes no fixed E2E password into package.json", () => {
    const scripts = (JSON.parse(text("package.json")) as { scripts: Record<string, string> }).scripts;
    const e2e = Object.entries(scripts).filter(([, command]) => command.includes("E2E_PASS"));
    expect(e2e.length).toBeGreaterThan(0);
    for (const [, command] of e2e) {
      expect(command).not.toContain("VControlHub-E2E-2026");
      expect(command).toContain('E2E_PASS="${E2E_PASS:-$(node -p');
    }
  });
});
