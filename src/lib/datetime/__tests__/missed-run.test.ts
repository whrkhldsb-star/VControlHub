import { describe, expect, it } from "vitest";
import { isMissedRun, plannedRunGraceMs } from "../missed-run";

describe("planned work after an outage", () => {
  const due = new Date("2026-12-08T03:00:00Z");
  const later = (minutes: number) => new Date(due.getTime() + minutes * 60_000);

  it("is made up for within half an hour and not at noon", () => {
    expect(isMissedRun(due, later(10))).toBe(false);
    expect(isMissedRun(due, later(6 * 60))).toBe(true);
  });

  it("takes another window from the environment when it is a sane number of minutes", () => {
    expect(plannedRunGraceMs("15")).toBe(15 * 60_000);
    for (const nonsense of [undefined, "", "-5", "soon"]) expect(plannedRunGraceMs(nonsense)).toBe(30 * 60_000);
    expect(plannedRunGraceMs("999999")).toBe(24 * 60 * 60_000);
  });
});
