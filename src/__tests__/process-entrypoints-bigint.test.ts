import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("process entrypoints use native BigInt behavior", () => {
  it.each(["src/worker.ts", "src/ssh-ws-proxy.ts", "src/instrumentation-node.ts"])("%s leaves the prototype alone", (file) => {
    const source = readFileSync(file, "utf8");
    expect(source).not.toContain("bigint-patch");
    expect(source).not.toMatch(/BigInt\s*(?:\.\s*prototype|\[\s*["']prototype["']\s*\])/);
  });

  it("has no global JSON conversion in the test runtime", () => {
    expect("toJSON" in BigInt.prototype).toBe(false);
    expect(() => JSON.stringify(BigInt(1))).toThrow(TypeError);
  });
});
