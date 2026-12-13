import { describe, expect, it } from "vitest";
import { serializeEntrySize } from "../serialize-bigint";
import { serializeBigInt } from "@/lib/format/bigint-json";

describe("BigInt JSON values", () => {
  it.each([
    [BigInt(Number.MIN_SAFE_INTEGER), Number.MIN_SAFE_INTEGER],
    [BigInt(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
    [BigInt("-9007199254740992"), "-9007199254740992"],
    [BigInt("9007199254740992"), "9007199254740992"],
    [BigInt("9223372036854775807"), "9223372036854775807"],
    [null, null],
  ] as const)("serializes %s without rounding", (size, expected) => {
    const row = { id: "file", size };
    expect(serializeBigInt(size)).toBe(expected);
    expect(serializeEntrySize(row)).toEqual({ id: "file", size: expected });
    expect(row.size).toBe(size);
  });
});
