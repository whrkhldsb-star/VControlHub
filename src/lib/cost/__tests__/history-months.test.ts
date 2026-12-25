// @vitest-environment node
import { describe, expect, it } from "vitest";

import { historyMonths } from "../history-months";

describe("the months a month's costs are compared within", () => {
  it("are the twelve up to now, whichever of them is open", () => {
    const months = historyMonths("2026-12", "2026-12");
    expect(months).toHaveLength(12);
    expect([months[0], months[11]]).toEqual(["2026-01", "2026-12"]);
    expect(historyMonths("2026-11", "2026-12")).toEqual(months);
    expect(historyMonths("2026-01", "2026-12")).toEqual(months);
    expect(historyMonths("2026-03", "2026-03")).toEqual(expect.arrayContaining(["2025-04", "2025-12", "2026-01", "2026-03"]));
  });

  it("are the twelve before those for an earlier month, and the coming ones for a later month", () => {
    const earlier = historyMonths("2025-12", "2026-12");
    expect([earlier[0], earlier[11]]).toEqual(["2025-01", "2025-12"]);
    expect(historyMonths("2025-01", "2026-12")).toEqual(earlier);
    const later = historyMonths("2027-01", "2026-12");
    expect([later[0], later[11]]).toEqual(["2027-01", "2027-12"]);
  });
});
