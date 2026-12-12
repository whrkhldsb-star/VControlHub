import { describe, expect, it } from "vitest";
import { serializeBigInt, stringifyWithBigInt, toJsonDto } from "../bigint-json";

describe("explicit BigInt JSON boundaries", () => {
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  const firstUnsafe = max + BigInt(1);

  it.each([
    [BigInt(0), 0],
    [max, Number.MAX_SAFE_INTEGER],
    [-max, Number.MIN_SAFE_INTEGER],
    [firstUnsafe, "9007199254740992"],
    [-firstUnsafe, "-9007199254740992"],
    [firstUnsafe + BigInt(1), "9007199254740993"],
  ] as const)("preserves %s in scalar, object and text form", (input, expected) => {
    expect(serializeBigInt(input)).toBe(expected);
    expect(toJsonDto(input)).toBe(expected);
    expect(JSON.parse(stringifyWithBigInt(input))).toBe(expected);
  });

  it("handles nested arrays, dates and existing decimal text without mutating the source", () => {
    const date = new Date("2026-10-01T00:00:00Z");
    const input = { date, entries: [{ sizes: [BigInt(-5), firstUnsafe, null, "42"] }] };
    const expected = { date: date.toISOString(), entries: [{ sizes: [-5, "9007199254740992", null, "42"] }] };
    expect(toJsonDto(input)).toEqual(expected);
    expect(stringifyWithBigInt(input, 2)).toBe(JSON.stringify(expected, null, 2));
    expect(input.entries[0]!.sizes[1]).toBe(firstUnsafe);
    expect("toJSON" in BigInt.prototype).toBe(false);
  });
});
