import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `assertNoDuplicateServerHost` has a security contract. Its error
 * message names the colliding node and its `user@host:port`, so the lookup must
 * stay inside the caller's tenant: `server:write` is an ordinary operator
 * permission and `host` is the only input, so an unscoped query turns "add a
 * VPS" into a probe that reports another team's node name and SSH user for any
 * IP the attacker guesses. `serverTeamWhere` — not the loose `teamWhere` — is
 * the right filter, matching how every other query on this model treats a
 * `teamId: null` row as quarantined legacy data rather than a shared node.
 *
 * `team-scope` is kept real so the filter shapes are the production ones.
 */
const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: mocks.acquireAdvisoryLock }));

vi.mock("@/lib/db", () => ({
  prisma: { server: { findFirst: mocks.findFirst } },
}));

import { assertNoDuplicateServerHost, buildDuplicateServerError, duplicateServerEndpointWhere, formatServerEndpoint, lockServerHost } from "../duplicate-host";

type Normalized = Parameters<typeof assertNoDuplicateServerHost>[0];

/** The duplicate check reads `host` and `port` (the kind of node defaults to LINUX); the rest satisfies the type. */
const normalized = {
  name: "web-01",
  host: "203.0.113.10",
  port: 22,
  username: "root",
} as unknown as Normalized;

const operator = {
  userId: "u_1",
  roles: ["operator"] as never,
  currentTeamId: "team_1",
};

describe("assertNoDuplicateServerHost", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirst.mockReset();
    mocks.findFirst.mockResolvedValue(null);
  });

  it("scopes the lookup to the caller's team", async () => {
    await assertNoDuplicateServerHost(normalized, { session: operator });
    expect(mocks.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ host: { equals: "203.0.113.10", mode: "insensitive" }, AND: expect.arrayContaining([{ teamId: "team_1" }]) }),
      }),
    );
  });

  it("does not report another team's node as a duplicate", async () => {
    // The query carries the team filter, so a foreign row simply is not found.
    // Without the filter the thrown message would disclose that team's node
    // name and `user@host:port` to anyone holding server:write.
    mocks.findFirst.mockResolvedValue(null);
    await expect(assertNoDuplicateServerHost(normalized, { session: operator })).resolves.toBeUndefined();
  });

  it("still reports a duplicate inside the caller's own team", async () => {
    mocks.findFirst.mockResolvedValue({
      id: "srv_existing",
      name: "web-01",
      host: "203.0.113.10",
      port: 22,
      username: "root",
      enabled: true,
    });
    await expect(assertNoDuplicateServerHost(normalized, { session: operator })).rejects.toMatchObject({
      status: 409,
    });
  });

  it("treats a teamless caller as colliding with nothing rather than with every legacy row", async () => {
    // `serverTeamWhere` quarantines teamId:null: the nested empty set matches no row.
    // Failing this direction is safe — host uniqueness is a UX guard against
    // managing one box twice (the column has no @@unique), not an invariant.
    await assertNoDuplicateServerHost(normalized, {
      session: { userId: "u_2", roles: ["operator"] as never, currentTeamId: null },
    });
    expect(mocks.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ teamId: { in: [] }, AND: { teamId: { in: [] } } }),
      }),
    );
  });

  it("lets a platform manager see every team's hosts", async () => {
    // A global manager legitimately administers the whole fleet, so the
    // duplicate warning is useful rather than a disclosure.
    await assertNoDuplicateServerHost(normalized, {
      session: { userId: "admin", roles: ["admin"] as never, currentTeamId: null },
    });
    expect(mocks.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { host: { equals: "203.0.113.10", mode: "insensitive" }, port: 22, operatingSystem: "LINUX", team: { isNot: { deletedAt: { not: null } } } } }),
    );
  });

  it("excludes the row being edited so an update is not its own duplicate", async () => {
    await assertNoDuplicateServerHost(normalized, { excludeId: "srv_self", session: operator });
    expect(mocks.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ host: { equals: "203.0.113.10", mode: "insensitive" }, id: { not: "srv_self" }, AND: expect.arrayContaining([{ teamId: "team_1" }]) }),
      }),
    );
  });

  it("applies no team filter when no session is supplied", async () => {
    // Maintenance scripts and system callers pass none; documenting this keeps
    // the "sessionless means unscoped" behaviour a deliberate choice rather
    // than an accident a future edit can reintroduce at a request path.
    await assertNoDuplicateServerHost(normalized);
    expect(mocks.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { host: { equals: "203.0.113.10", mode: "insensitive" }, port: 22, operatingSystem: "LINUX" } }),
    );
  });

  it("selects only the fields the error message needs", async () => {
    await assertNoDuplicateServerHost(normalized, { session: operator });
    const select = mocks.findFirst.mock.calls[0]![0].select as Record<string, boolean>;
    expect(Object.keys(select).sort()).toEqual(["enabled", "host", "id", "name", "port", "username"]);
  });
});

describe("buildDuplicateServerError", () => {
  it("names the colliding node and its endpoint", () => {
    const message = buildDuplicateServerError({
      id: "srv_1",
      name: "web-01",
      host: "203.0.113.10",
      port: 2222,
      username: "deploy",
      enabled: true,
    });
    expect(message).toContain("web-01");
    expect(message).toContain("deploy@203.0.113.10:2222");
  });
});

it("takes two spellings of a host name for one address, in the lock and in the lookup", async () => {
  await lockServerHost("Desk.Example.com");
  await lockServerHost("desk.example.com");
  expect(new Set(mocks.acquireAdvisoryLock.mock.calls.map((call) => JSON.stringify(call))).size).toBe(1);
  expect(duplicateServerEndpointWhere({ host: "Desk.Example.com", port: 3389, operatingSystem: "WINDOWS" })).toMatchObject({ host: { mode: "insensitive" } });
});

it("formats an endpoint as user@host:port", () => {
  expect(formatServerEndpoint({ host: "h", port: 22, username: "root" })).toBe("root@h:22");
});
