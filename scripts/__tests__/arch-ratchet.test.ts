// @vitest-environment node
import { describe, expect, it } from "vitest";
import { compareToBaseline, toBaseline, type Metric } from "../arch/ratchet";

describe("arch ratchet", () => {
  const metric = (id: string, gate: Metric["gate"], items: Record<string, number>, value = Object.keys(items).length): Metric => ({ id, title: id, gate, value, items });
  const baseline = toBaseline([
    metric("set", "set", { "a.ts": 1, "b.ts": 1 }),
    metric("capped", "capped", { "big.ts": 900 }),
    metric("total", "total", { "x.ts": 3 }, 3),
  ]);

  it("passes when nothing changed", () => {
    expect(compareToBaseline([metric("set", "set", { "a.ts": 1, "b.ts": 1 }), metric("capped", "capped", { "big.ts": 900 }), metric("total", "total", { "x.ts": 3 }, 3)], baseline)).toEqual({ regressions: [], improvements: [], unbaselined: [] });
  });

  it("fails on growth, on a new item even when the count is unchanged, and on a grown capped item", () => {
    const result = compareToBaseline([metric("set", "set", { "a.ts": 1, "c.ts": 1 }), metric("capped", "capped", { "big.ts": 901 }), metric("total", "total", { "y.ts": 4 }, 4)], baseline);
    expect(result.regressions.map((delta) => delta.message)).toEqual(["new: c.ts", "big.ts: 900 -> 901", "total: 3 -> 4 (grew: y.ts (+4))"]);
  });

  const oversized = (items: Record<string, number>) => metric("size.oversizedFiles", "capped", items);
  const beforeSplit = toBaseline([oversized({ "service.ts": 1500, "other.ts": 650 })]);

  it("accepts renamed or retained split sources even when the number of oversized files increases", () => {
    const splits: Record<string, number>[] = [
      { "queries.ts": 600 },
      { "queries.ts": 600, "commands.ts": 550 },
      { "service.ts": 800, "queries.ts": 600 },
    ];
    for (const items of splits) {
      const current = [oversized({ ...items, "other.ts": 650 })];
      const result = compareToBaseline(current, beforeSplit);
      expect(result.regressions).toEqual([]);
      expect(result.improvements).toContainEqual(expect.objectContaining({ message: expect.stringContaining("total oversized LOC") }));
      expect(compareToBaseline(current, toBaseline(current)).improvements).toEqual([]);
    }
  });

  it("requires a strict decrease across the whole split and keeps individual caps on surviving files", () => {
    const check = (items: Record<string, number>) => compareToBaseline([oversized({ "other.ts": 650, ...items })], beforeSplit);
    expect(check({ "service.ts": 1500, "new.ts": 501 }).regressions).toContainEqual(expect.objectContaining({ message: "new: new.ts (501)" }));
    expect(check({ "queries.ts": 900, "commands.ts": 600 }).regressions).not.toHaveLength(0);
    expect(check({ "queries.ts": 901, "commands.ts": 600 }).regressions).not.toHaveLength(0);
    expect(check({ "queries.ts": 600, "other.ts": 651 }).regressions).toEqual([{ metric: "size.oversizedFiles", message: "other.ts: 650 -> 651" }]);
  });

  it("reports unrecorded improvements and lets 'total' items move between files", () => {
    const result = compareToBaseline([metric("set", "set", { "a.ts": 1 }), metric("capped", "capped", { "big.ts": 899 }), metric("total", "total", { "moved.ts": 3 }, 3), metric("fresh", "total", {}, 0)], baseline);
    expect(result.regressions).toEqual([]);
    expect(result.improvements.map((delta) => delta.message)).toEqual(["set: 2 -> 1", "gone: b.ts", "big.ts: 900 -> 899"]);
    expect(result.unbaselined).toEqual(["fresh"]);
  });
});
