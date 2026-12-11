import { describe, expect, it } from "vitest";

import { isRecord } from "../type-guards";

describe("isRecord", () => {
  it("accepts objects, including ones without a prototype", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ key: "value" })).toBe(true);
    expect(isRecord(Object.create(null))).toBe(true);
    expect(isRecord(new Date(0))).toBe(true);
  });

  it("rejects null, arrays, functions and primitives", () => {
    for (const value of [null, undefined, [], ["value"], () => undefined, "text", 0, 1, true, false, Symbol("s"), BigInt(1)]) {
      expect(isRecord(value)).toBe(false);
    }
  });
});
