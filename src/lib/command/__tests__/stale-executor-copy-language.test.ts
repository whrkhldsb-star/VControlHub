import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), "utf8");

describe("S5 AI and command polish", () => {
  it("writes the stale-executor sentence in the platform's language, never a fixed English one", () => {
    const recovery = read("src/lib/command/service-recovery.ts");
    expect(recovery).toContain('return t("backend.command.staleUnknownStderr");');
    expect(recovery).not.toMatch(/STALE_UNKNOWN_STDERR\s*=/);
  });
});
