import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

/** Run by hand: they need a terminal gateway, a remote desktop host or a running installation. */
const BY_HAND = new Set(["live-production-acceptance", "ssh-terminal-layout", "ssh-terminal-modes", "ssh-terminal-resilience", "windows-rdp"]);

describe("the groups of browser specs", () => {
  // A new spec that no group names is never run: one that was broken from its first day lay there unnoticed.
  it("name every spec that is not run by hand", () => {
    const groups = Object.values(JSON.parse(read("e2e/groups.json")) as Record<string, string[]>).flat();
    const specs = readdirSync(join(root, "e2e")).filter((file) => file.endsWith(".spec.ts")).map((file) => file.slice(0, -".spec.ts".length));
    expect(specs.length).toBeGreaterThan(20);
    expect(specs.filter((spec) => !BY_HAND.has(spec) && !groups.includes(spec))).toEqual([]);
    expect([...BY_HAND].filter((spec) => !specs.includes(spec))).toEqual([]);
  });
});
