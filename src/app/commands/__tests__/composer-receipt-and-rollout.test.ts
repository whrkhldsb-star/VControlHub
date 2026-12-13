import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), "utf8");

describe("S1 shard 1 polish on this HEAD", () => {
  it("localizes a command receipt and stages a rollout only across several targets", () => {
    const composer = read("src/app/commands/direct-command-composer.tsx");
    expect(composer).toContain("getDomainStatusLabel(t, receipt.status)");
    expect(composer).toMatch(/const staged = selected\.length > 1 \|\| canaryFirst;/);
    expect(composer).toMatch(/\{staged && <section data-card[^>]*data-rollout-controls/);
  });
});
