import { expect, it } from "vitest";
import { completedDownloadBytes, storedByteCount } from "../dto";
import { toJsonDto } from "@/lib/format/bigint-json";

it("converts nested task, relay and daemon integers before JSON encoding", () => {
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  const large = max + BigInt(2);
  const completedAt = new Date("2026-08-01T12:30:00Z");
  const dto = toJsonDto({
    tasks: [{ fileSize: large, completedBytes: max, totalBytes: "42", completedAt, errorMessage: null }],
    files: [{ size: BigInt(0) }, { size: large }],
    globalStat: { downloadSpeed: BigInt(42), min: -max, belowMin: -large },
  });
  expect(dto).toEqual({
    tasks: [{ fileSize: "9007199254740993", completedBytes: Number.MAX_SAFE_INTEGER, totalBytes: "42",
      completedAt: completedAt.toISOString(), errorMessage: null }],
    files: [{ size: 0 }, { size: "9007199254740993" }],
    globalStat: { downloadSpeed: 42, min: Number.MIN_SAFE_INTEGER, belowMin: "-9007199254740993" },
  });
  expect(JSON.parse(JSON.stringify(dto))).toEqual(dto);
});

it("persists exact decimal counters for both single-file and multi-file relay completion", () => {
  expect(completedDownloadBytes([{ size: 42 }])).toEqual({ completedBytes: "42", totalBytes: "42", fileSize: "42" });
  const total = "9007199254740993";
  expect(completedDownloadBytes([{ size: Number.MAX_SAFE_INTEGER }, { size: BigInt(2) }])).toEqual({
    completedBytes: total, totalBytes: total, fileSize: total,
  });
  expect(storedByteCount(total)).toBe(total);
  expect(storedByteCount(BigInt(total))).toBe(total);
  expect(storedByteCount("0000")).toBe("0");
  expect(storedByteCount(-1)).toBeNull();
});
