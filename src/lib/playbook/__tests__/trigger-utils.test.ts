import { describe, expect, it, vi } from "vitest";

import {
  computeNextPlaybookCronRun,
  isValidPlaybookCronExpression,
  metricMatchesThreshold,
  metricValueForTrigger,
  normalizePlaybookCronExpression,
  parseMetricMatchState,
} from "../trigger-utils";

describe("Playbook trigger utilities", () => {
  it("accepts only valid five-field Cron expressions", () => {
    expect(normalizePlaybookCronExpression("  0   3  * * * ")).toBe("0 3 * * *");
    expect(isValidPlaybookCronExpression("0 3 * * *")).toBe(true);
    expect(isValidPlaybookCronExpression("0 3 * * * *")).toBe(false);
    expect(isValidPlaybookCronExpression("not a cron expression")).toBe(false);
  });

  it("computes Cron schedules in the application time zone", () => {
    // 2026-01-02 02:00 Asia/Shanghai; the next 03:00 occurrence is 19:00Z.
    const next = computeNextPlaybookCronRun("0 3 * * *", new Date("2026-01-01T18:00:00.000Z"));
    expect(next.toISOString()).toBe("2026-01-01T19:00:00.000Z");
  });

  it("uses the same hashed fields to validate and schedule every parse of a normalized expression", () => {
    const from = new Date("2026-01-01T00:00:00Z");
    const valid = "H(1-59) 0 H(28-29) 2 *";
    const borderline = "0 0 H(28-30) 2 *"; // A draw of February 30 would be rejected.
    const random = vi.spyOn(Math, "random");
    try {
      const next = computeNextPlaybookCronRun(valid, from);
      const accepted = isValidPlaybookCronExpression(borderline);
      const boundaryNext = accepted ? computeNextPlaybookCronRun(borderline, from) : null;
      for (let i = 0; i < 12; i++) {
        const spaced = (s: string) => ` ${s.replaceAll(" ", i % 2 ? "  " : "\t")} `;
        expect(isValidPlaybookCronExpression(spaced(valid))).toBe(true);
        expect(computeNextPlaybookCronRun(spaced(valid), from)).toEqual(next);
        expect(isValidPlaybookCronExpression(spaced(borderline))).toBe(accepted);
        if (boundaryNext) expect(computeNextPlaybookCronRun(spaced(borderline), from)).toEqual(boundaryNext);
        else expect(() => computeNextPlaybookCronRun(spaced(borderline), from)).toThrow();
      }
      expect(random).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
    }
  });

  it("maps trigger metrics and evaluates all supported comparison operators", () => {
    const reading = { cpu: 81, mem: 64, diskMax: 90 };
    expect(metricValueForTrigger("cpu_usage", reading)).toBe(81);
    expect(metricValueForTrigger("mem_usage", reading)).toBe(64);
    expect(metricValueForTrigger("disk_usage", reading)).toBe(90);
    expect(metricMatchesThreshold(81, "gt", 80)).toBe(true);
    expect(metricMatchesThreshold(81, "gte", 81)).toBe(true);
    expect(metricMatchesThreshold(81, "lt", 80)).toBe(false);
    expect(metricMatchesThreshold(81, "lte", 81)).toBe(true);
    expect(metricMatchesThreshold(81, "eq", 81)).toBe(true);
  });

  it("drops malformed metric edge state instead of trusting it", () => {
    expect(parseMetricMatchState({
      valid: { breached: true, sampleAt: "2026-08-20T00:00:00.000Z", value: 91 },
      badDate: { breached: true, sampleAt: "later", value: 91 },
      badValue: { breached: false, sampleAt: "2026-08-20T00:00:00.000Z", value: "91" },
    }, new Date("2026-08-20T01:00:00.000Z"))).toEqual({
      valid: { breached: true, sampleAt: "2026-08-20T00:00:00.000Z", value: 91 },
    });
  });

  it("prunes edge state for servers that stopped reporting, so deleted keys cannot accumulate", () => {
    const now = new Date("2026-08-28T00:00:00.000Z");

    const state = parseMetricMatchState({
      // Still reporting — kept.
      live: { breached: true, sampleAt: "2026-08-27T23:00:00.000Z", value: 91 },
      // Right at the edge of the 7-day window — kept.
      edge: { breached: true, sampleAt: "2026-08-21T00:00:01.000Z", value: 88 },
      // Server deleted from the fleet weeks ago. Keeping it would grow the column
      // forever, and a re-added server would be compared against this stale
      // `breached: true` and never fire its alert again.
      deleted: { breached: true, sampleAt: "2026-08-01T00:00:00.000Z", value: 95 },
    }, now);

    expect(Object.keys(state).sort()).toEqual(["edge", "live"]);
  });
});
