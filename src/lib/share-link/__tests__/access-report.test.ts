import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  logFindMany: vi.fn(), logGroupBy: vi.fn(), shareFindMany: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: {
  shareAccessLog: { findMany: mocks.logFindMany, groupBy: mocks.logGroupBy },
  shareLink: { findMany: mocks.shareFindMany },
} }));

import { getShareAccessReport } from "../service";

describe("share access aggregate report", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.logFindMany
      .mockResolvedValue([{ id: "log-1", action: "download", ip: "203.0.113.1", userAgent: "Browser", accessedAt: new Date("2026-07-14T00:00:00Z"), shareLink: { id: "share-1", name: "Report", path: "docs/report.pdf", permissionLevel: "download", revokedAt: null } }]);
    mocks.logGroupBy
      .mockResolvedValueOnce([
        { shareLinkId: "share-1", action: "view", _count: { _all: 2 }, _sum: { bytesSent: null } },
        { shareLinkId: "share-1", action: "download", _count: { _all: 1 }, _sum: { bytesSent: BigInt("9007199254740993") } },
        { shareLinkId: "share-1", action: "stream", _count: { _all: 2 }, _sum: { bytesSent: BigInt(10) } },
      ])
      .mockResolvedValueOnce([{ ip: "203.0.113.1" }]);
    mocks.shareFindMany.mockResolvedValue([{ id: "share-1", name: "Report", path: "docs/report.pdf", permissionLevel: "download", revokedAt: null }]);
  });

  it("aggregates totals and forces share-link team scope on every query", async () => {
    const report = await getShareAccessReport({ session: { userId: "admin", roles: ["admin"], currentTeamId: null }, days: 30 });
    expect(report.totals).toEqual({ total: 5, view: 2, download: 1, stream: 2, passwordAttempt: 0, uniqueIps: 1, bytesSent: "9007199254741003" });
    expect(report.byShare[0]).toMatchObject({ shareId: "share-1", total: 5, view: 2, download: 1, stream: 2, bytesSent: "9007199254741003" });
    expect(report.logs[0]?.bytesSent).toBeNull();
    expect(() => JSON.stringify(report)).not.toThrow();
    expect(report.logs[0]?.accessedAt).toBe("2026-07-14T00:00:00.000Z");
    const active = { team: { isNot: { deletedAt: { not: null } } } };
    expect(mocks.logGroupBy).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ shareLink: active }) }));
    expect(mocks.logGroupBy).toHaveBeenNthCalledWith(2, {
      by: ["ip"],
      where: expect.objectContaining({ ip: { not: null }, shareLink: active }),
    });
  });

  it("applies action filters and bounds report inputs", async () => {
    await getShareAccessReport({ session: { userId: "viewer", roles: ["viewer"], currentTeamId: "team-1" }, days: 999, action: "download", take: 999 });
    // Null-team share links are quarantined for non-global actors: the report
    // scope is the viewer's own team only, never { OR: [team, null] }.
    expect(mocks.logFindMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ take: 500, where: expect.objectContaining({ action: "download", shareLink: { teamId: "team-1", team: { deletedAt: null } } }) }));
  });
});
