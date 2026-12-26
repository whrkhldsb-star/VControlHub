import { describe, expect, it, vi } from "vitest";

import { listAlertRules } from "@/lib/alert/service";

const db = vi.hoisted(() => ({ alertRule: { findMany: vi.fn() }, server: { findMany: vi.fn() }, userServerAccess: { findFirst: vi.fn() } }));
vi.mock("@/lib/db", () => ({ prisma: db }));

describe("alert rule visibility", () => {
  it("omits missing, transferred and unreadable targets from the rule list", async () => {
    const rule = (id: string, serverIds: string[], enabled = true) => ({ id, teamId: "a", serverIds, excludedServerIds: [], enabled });
    db.alertRule.findMany.mockResolvedValue([
      rule("eligible", ["one", "two"]), rule("missing", ["one", "gone"]), rule("moved", ["one", "transferred"]),
      rule("team-wide", []), rule("disabled-unbound", [], false),
    ]);
    const owned = [{ id: "one", teamId: "a" }, { id: "two", teamId: "a" }];
    // An all-customer admin can read the transferred server, but it no longer belongs to this rule.
    db.server.findMany.mockResolvedValueOnce([...owned, { id: "transferred", teamId: "b" }]);
    expect((await listAlertRules({ userId: "admin", roles: ["admin"], currentTeamId: null })).map(r => r.id))
      .toEqual(["eligible", "team-wide", "disabled-unbound"]);
    db.userServerAccess.findFirst.mockResolvedValueOnce({ serverId: "denied" });
    db.server.findMany.mockResolvedValueOnce(owned);
    expect((await listAlertRules({ userId: "operator", roles: ["operator"], currentTeamId: "a" })).map(r => r.id))
      .toEqual(["eligible", "disabled-unbound"]);
  });
});
