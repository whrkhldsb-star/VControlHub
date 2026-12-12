import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeExpectedTeam, EXPECTED_TEAM_HEADER } from "@/lib/http/expected-team";
import { POST } from "../route";

const { authorize, read, servers } = vi.hoisted(() => ({ authorize: vi.fn(), read: vi.fn(), servers: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: authorize }));
vi.mock("@/lib/db", () => ({ prisma: { job: { findMany: read }, server: { findMany: servers } } }));

function query(jobIds: unknown, team = "team") {
  return POST(new Request("http://local/api/quick-services/job-states", {
    method: "POST", body: JSON.stringify({ jobIds }),
    headers: { [EXPECTED_TEAM_HEADER]: encodeExpectedTeam(team) },
  }));
}

describe("quick service job states", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authorize.mockResolvedValue({ session: { userId: "u", roles: [], currentTeamId: "team" } });
    read.mockResolvedValue([{ id: "job", status: "RUNNING", createdBy: "u", payload: {} }]);
    servers.mockResolvedValue([]);
  });

  it.each([401, 403])("returns %i before reading jobs", async (status) => {
    authorize.mockResolvedValueOnce(new Response(null, { status }));
    expect((await query(["job"])).status).toBe(status);
    expect(authorize).toHaveBeenCalledWith("docker:manage");
    expect(read).not.toHaveBeenCalled();
  });

  it("rejects invalid ids and stale customer headers", async () => {
    expect((await query([{}])).status).toBe(400);
    expect((await query(["job"], "other")).status).toBe(409);
    expect(read).not.toHaveBeenCalled();
  });

  it("requires the live customer even for the creator after account reassignment", async () => {
    authorize.mockResolvedValueOnce({ session: { userId: "u", roles: [], currentTeamId: "customer-b" } });
    read.mockResolvedValueOnce([]);
    expect(await (await query(["job-from-a"], "customer-b")).json()).toEqual({ jobs: [] });
    expect(read.mock.calls[0]![0].where).toEqual({ AND: [
      { id: { in: ["job-from-a"] }, type: "quick_service.lifecycle" },
      { AND: [
        { teamId: "customer-b", team: { deletedAt: null } },
        { OR: expect.arrayContaining([
          expect.objectContaining({ targetServerId: null }),
          { type: "quick_service.lifecycle", targetServer: { is: expect.any(Object) } },
        ]) },
      ] },
    ] });
  });

  it("hides a server-bound job and its error even from its creator after per-server access is revoked", async () => {
    read.mockResolvedValueOnce([
      { id: "job-revoked", status: "FAILED", createdBy: "u", errorMessage: "secret stderr", payload: { serverId: "srv-1", action: "install", slug: "alist" } },
    ]);
    servers.mockResolvedValueOnce([]);
    expect(await (await query(["job-revoked"], "team")).json()).toEqual({ jobs: [] });
    expect(servers).toHaveBeenCalledOnce();
  });

  it("allows administrators to follow jobs on the hub host", async () => {
    authorize.mockResolvedValueOnce({ session: { userId: "admin", roles: ["admin"], currentTeamId: "team" } });
    await query(["job"]);
    expect(read.mock.calls[0]![0].where.AND[1].AND).toContainEqual({
      OR: [{ teamId: "team", team: { deletedAt: null } }, { teamId: null }],
    });
  });
});
