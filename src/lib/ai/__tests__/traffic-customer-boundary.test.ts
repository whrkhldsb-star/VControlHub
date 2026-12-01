import { expect, it, vi } from "vitest";
const s = vi.hoisted(() => ({
  groupBy: vi.fn(async () => []),
  latest: vi.fn(async () => ({ source: "local", serverId: null, iface: "hub-private-iface", rxRateBps: 123, txRateBps: 456, sampledAt: new Date() })),
}));
vi.mock("@/lib/db", () => ({ prisma: { trafficSnapshot: { groupBy: s.groupBy, findFirst: s.latest } } }));
const { executeServerlessQuery } = await import("../hosted-safe-queries");
it("scopes customer traffic to visible servers without the Hub", async () => {
  await executeServerlessQuery({ actionType: "query_traffic", params: {} }, { userId: "u", roles: [], currentTeamId: "customer" });
  for (const query of [s.groupBy, s.latest]) {
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ where: { sampledAt: expect.anything(), server: { AND: expect.arrayContaining([{ teamId: "customer" }]) } } }));
  }
});
