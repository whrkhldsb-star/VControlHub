import { beforeEach, describe, expect, it, vi } from "vitest";
import { encodeExpectedTeam, EXPECTED_TEAM_HEADER } from "@/lib/http/expected-team";
import { POST } from "../route";

const { authorize, read } = vi.hoisted(() => ({ authorize: vi.fn(), read: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: authorize }));
vi.mock("@/lib/quick-service/job-status-query", () => ({ readQuickServiceJobStates: read }));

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
    read.mockResolvedValue([{ id: "job", status: "running" }]);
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

  it("gives the reader the user's own jobs and active customer", async () => {
    expect(await (await query(["job"])).json()).toEqual({ jobs: [{ id: "job", status: "running" }] });
    expect(read).toHaveBeenCalledWith(["job"], {
      userId: "u", seesEveryError: false, scope: { OR: [{ createdBy: "u" }, { teamId: "team" }] },
    });
  });

  it("allows administrators to follow jobs on the hub host", async () => {
    authorize.mockResolvedValueOnce({ session: { userId: "admin", roles: ["admin"], currentTeamId: "team" } });
    await query(["job"]);
    expect(read).toHaveBeenCalledWith(["job"], { userId: "admin", seesEveryError: true, scope: {} });
  });
});
