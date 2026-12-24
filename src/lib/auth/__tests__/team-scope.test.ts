/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tenant isolation in this codebase is enforced by these `where`-fragment
 * builders, spread into service-layer queries. Every consumer test mocks this
 * module, so without this file nothing pins the semantics the whole isolation
 * model rests on.
 *
 * All tenant query helpers quarantine null-team legacy rows. A public record
 * must have its own explicit visibility rule rather than relying on null.
 */

import type { TeamSession } from "../team-scope";

const mocks = vi.hoisted(() => ({ teamMemberFindUnique: vi.fn(), serverFindMany: vi.fn() }));

vi.mock("@/lib/db", () => ({
  prisma: { teamMember: { findUnique: mocks.teamMemberFindUnique }, server: { findMany: mocks.serverFindMany } },
}));
vi.mock("@/lib/i18n/service-translations", () => ({ t: (key: string) => key }));

const {
  assertUserInActorScope,
  commandRequestTeamWhere,
  deploymentRunTeamWhere,
  imageTeamWhere,
  isGlobalTeamManager,
  playbookTeamWhere,
  serverOriginData,
  serverProfileTeamWhere,
  serverTeamWhere,
  syncJobTeamWhere,
  teamAccessFilter,
  teamCreateData,
  teamCreateDataForServers,
  teamWhere,
  userDirectoryWhere,
} = await import("../team-scope");

/** `admin` is the only default role carrying team:manage. */
const ADMIN: TeamSession = { userId: "u_admin", roles: ["admin"], currentTeamId: null };
const ADMIN_IN_TEAM: TeamSession = { userId: "u_admin", roles: ["admin"], currentTeamId: "team_a" };
const MEMBER: TeamSession = { userId: "u_member", roles: ["operator"], currentTeamId: "team_a" };
const TEAMLESS: TeamSession = { userId: "u_free", roles: ["operator"], currentTeamId: null };

const STRICT_HELPERS = [
  ["serverTeamWhere", serverTeamWhere],
  ["commandRequestTeamWhere", commandRequestTeamWhere],
  ["syncJobTeamWhere", syncJobTeamWhere],
  ["deploymentRunTeamWhere", deploymentRunTeamWhere],
  ["playbookTeamWhere", playbookTeamWhere],
  ["imageTeamWhere", imageTeamWhere],
] as const;

describe("isGlobalTeamManager", () => {
  it("recognises team:manage and nothing weaker", () => {
    expect(isGlobalTeamManager(ADMIN)).toBe(true);
    // Customer accounts never hold team:manage, whatever their template.
    expect(isGlobalTeamManager(MEMBER)).toBe(false);
    expect(isGlobalTeamManager({ ...MEMBER, roles: ["viewer"] })).toBe(false);
    expect(isGlobalTeamManager({ ...MEMBER, roles: [] })).toBe(false);
  });
});

describe("teamWhere (strict tenant ownership)", () => {
  it("applies no filter for an administrator viewing all customers", () => {
    expect(teamWhere(ADMIN)).toEqual({});
  });

  it("scopes an administrator to the customer it selected", () => {
    expect(teamWhere(ADMIN_IN_TEAM)).toEqual({ teamId: "team_a" });
  });

  it("admits only the selected workspace", () => {
    expect(teamWhere(MEMBER)).toEqual({ teamId: "team_a" });
  });

  it("matches no rows without a team context", () => {
    expect(teamWhere(TEAMLESS)).toEqual({ teamId: { in: [] }, AND: { teamId: { in: [] } } });
  });

  it("never leaks another team's id into the fragment", () => {
    expect(JSON.stringify(teamWhere({ ...MEMBER, currentTeamId: "team_b" }))).not.toContain(
      "team_a",
    );
  });
});

describe("security-root helpers (strict: null teamId is quarantined)", () => {
  for (const [name, helper] of STRICT_HELPERS) {
    describe(name, () => {
      it("applies no filter for an administrator viewing all customers", () => {
        expect(helper(ADMIN)).toEqual(["serverTeamWhere", "playbookTeamWhere", "imageTeamWhere"].includes(name) ? { team: { isNot: { deletedAt: { not: null } } } } : {});
      });

      it("scopes an administrator to the selected customer without per-user narrowing", () => {
        expect(helper(ADMIN_IN_TEAM)).toMatchObject({ teamId: "team_a" });
      });

      it("pins the current team exactly, with no unassigned branch", () => {
        if (name === "serverTeamWhere") {
          expect(helper(MEMBER)).toMatchObject({ AND: [{ teamId: "team_a" }, { OR: [
            { userAccess: { none: { userId: MEMBER.userId } } },
            { userAccess: { some: { userId: MEMBER.userId, canRead: true } } },
          ] }] });
        } else if (name === "playbookTeamWhere" || name === "imageTeamWhere") {
          expect(helper(MEMBER)).toEqual({ teamId: "team_a", team: { deletedAt: null } });
        } else {
          expect(helper(MEMBER)).toEqual({ teamId: "team_a" });
        }
      });

      it("matches nothing at all without a team context", () => {
        const fragment = helper(TEAMLESS);

        // Must not be an empty (= unfiltered) fragment, and must not fall back to
        // the loose `teamId: null` shape, which would expose quarantined rows.
        expect(fragment).not.toEqual({});
        expect(fragment).not.toEqual({ teamId: null });
        // Said twice: a caller that adds its own id, customer or `AND` replaces at most one of them.
        expect({ ...fragment, id: "any-imported-id" }).toMatchObject(name === "serverTeamWhere" ? { AND: { teamId: { in: [] } } } : { teamId: { in: [] }, AND: { teamId: { in: [] } } });
      });

      it("never admits a null teamId for a non-manager", () => {
        for (const session of [MEMBER, TEAMLESS]) {
          expect(JSON.stringify(helper(session))).not.toContain('"teamId":null');
        }
      });
    });
  }
});


describe("serverProfileTeamWhere", () => {
  it("lets administrators change any server they can see", () => {
    expect(serverProfileTeamWhere(ADMIN)).toEqual(serverTeamWhere(ADMIN));
    expect(serverProfileTeamWhere(ADMIN_IN_TEAM)).toEqual(serverTeamWhere(ADMIN_IN_TEAM));
  });

  it("limits customer accounts to servers their customer added", () => {
    expect(serverProfileTeamWhere(MEMBER)).toEqual({
      AND: [serverTeamWhere(MEMBER, "manage"), { origin: "CUSTOMER" }],
    });
  });
});

describe("serverOriginData", () => {
  it("records platform servers for administrators and system callers", () => {
    expect(serverOriginData(ADMIN_IN_TEAM)).toEqual({ origin: "PLATFORM", addedById: "u_admin" });
    expect(serverOriginData({})).toEqual({ origin: "PLATFORM", addedById: null });
  });

  it("records customer servers for customer accounts", () => {
    expect(serverOriginData(MEMBER)).toEqual({ origin: "CUSTOMER", addedById: "u_member" });
  });
});

describe("userDirectoryWhere", () => {
  it("gives a global manager the whole directory", () => {
    expect(userDirectoryWhere(ADMIN)).toEqual({});
  });

  it("limits a member to themselves plus their team's members", () => {
    expect(userDirectoryWhere(MEMBER)).toEqual({
      OR: [
        { id: "u_member" },
        { teamMembership: { is: { teamId: "team_a" } } },
      ],
    });
  });

  it("limits a teamless user to themselves, preventing global enumeration", () => {
    expect(userDirectoryWhere(TEAMLESS)).toEqual({ id: "u_free" });
  });
});

describe("assertUserInActorScope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("lets a global manager reach anyone without a lookup", async () => {
    await expect(assertUserInActorScope(ADMIN, "someone-else")).resolves.toBeUndefined();
    expect(mocks.teamMemberFindUnique).not.toHaveBeenCalled();
  });

  it("always lets the actor reach themselves", async () => {
    await expect(assertUserInActorScope(TEAMLESS, "u_free")).resolves.toBeUndefined();
    expect(mocks.teamMemberFindUnique).not.toHaveBeenCalled();
  });

  it("rejects any other id when the actor has no team", async () => {
    await expect(assertUserInActorScope(TEAMLESS, "u_other")).rejects.toThrow(
      "backend.team.userNotFound",
    );
    expect(mocks.teamMemberFindUnique).not.toHaveBeenCalled();
  });

  it("accepts a member of the actor's current team", async () => {
    mocks.teamMemberFindUnique.mockResolvedValue({ userId: "u_other" });

    await expect(assertUserInActorScope(MEMBER, "u_other")).resolves.toBeUndefined();
    expect(mocks.teamMemberFindUnique).toHaveBeenCalledWith({
      where: { teamId_userId: { teamId: "team_a", userId: "u_other" } },
      select: { userId: true },
    });
  });

  it("reports a non-member as not-found rather than forbidden", async () => {
    // A 403 would confirm the account exists; this surface must not leak that.
    mocks.teamMemberFindUnique.mockResolvedValue(null);

    await expect(assertUserInActorScope(MEMBER, "u_other")).rejects.toMatchObject({
      name: "NotFoundError",
    });
  });
});

describe("teamCreateData", () => {
  it("stamps the current team onto new records", () => {
    expect(teamCreateData({ currentTeamId: "team_a" })).toEqual({ teamId: "team_a" });
  });

  it("rejects tenant resource creation without a selected workspace", () => {
    expect(() => teamCreateData({ currentTeamId: null })).toThrow("backend.team.activeTeamRequired");
  });
});

describe("teamCreateDataForServers", () => {
  const customer = (...teamIds: Array<string | null>) => mocks.serverFindMany.mockResolvedValue(teamIds.map((teamId) => ({ teamId })));
  beforeEach(() => mocks.serverFindMany.mockReset());

  it("keeps the selected customer without asking whose the servers are", async () => {
    await expect(teamCreateDataForServers(MEMBER, ["s1"])).resolves.toEqual({ teamId: MEMBER.currentTeamId });
    expect(mocks.serverFindMany).not.toHaveBeenCalled();
  });

  it("takes the servers' customer when an administrator looks at all customers", async () => {
    customer("team_b");
    await expect(teamCreateDataForServers(ADMIN, ["s1", "s2"])).resolves.toEqual({ teamId: "team_b" });
  });

  it("still asks for the choice when the servers do not say: of several customers, of none, or no server", async () => {
    for (const owners of [["team_a", "team_b"], [null], []] as const) {
      customer(...owners);
      await expect(teamCreateDataForServers(ADMIN, ["s1", "s2"])).rejects.toThrow("backend.team.activeTeamRequired");
    }
    await expect(teamCreateDataForServers(ADMIN, [])).rejects.toThrow("backend.team.activeTeamRequired");
  });

  it("never looks past an account that has no customer", async () => {
    customer("team_b");
    await expect(teamCreateDataForServers({ ...MEMBER, currentTeamId: null }, ["s1"])).rejects.toThrow("backend.team.activeTeamRequired");
    expect(mocks.serverFindMany).not.toHaveBeenCalled();
  });
});

describe("teamAccessFilter", () => {
  it("returns undefined — not {} — for a global manager", () => {
    // Callers spread this conditionally; {} and undefined are not interchangeable
    // at every call site, so the distinction is load-bearing.
    expect(teamAccessFilter(ADMIN)).toBeUndefined();
  });

  it("mirrors teamWhere for everyone else", () => {
    expect(teamAccessFilter(MEMBER)).toEqual(teamWhere(MEMBER));
    expect(teamAccessFilter(TEAMLESS)).toEqual(teamWhere(TEAMLESS));
  });
});
