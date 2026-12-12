import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiPermission: vi.fn(),
  jobFindFirst: vi.fn(),
  listJobEvents: vi.fn(),
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/db", () => ({ prisma: { job: { findFirst: mocks.jobFindFirst } } }));
vi.mock("@/lib/job/events", () => ({ listJobEvents: mocks.listJobEvents }));

const route = await import("../route");

const viewerSession = { userId: "user-1", roles: ["viewer"], currentTeamId: "team-1" };

describe("GET /api/jobs/[id]/events ownership scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiPermission.mockResolvedValue({ session: viewerSession });
    mocks.jobFindFirst.mockResolvedValue({ id: "job-1" });
    mocks.listJobEvents.mockResolvedValue([]);
  });

  it("requires an ordinary task reader to own the job in the active team", async () => {
    const response = await route.GET(new Request("http://local/api/jobs/job-1/events"), { params: Promise.resolve({ id: "job-1" }) });
    expect(response.status).toBe(200);
    expect(mocks.jobFindFirst).toHaveBeenCalledWith({
      where: {
        id: "job-1",
        AND: [
          { teamId: "team-1", team: { deletedAt: null } },
          { createdBy: "user-1" },
          { OR: expect.arrayContaining([expect.objectContaining({ targetServerId: null }), expect.objectContaining({ targetServer: expect.any(Object) })]) },
        ],
      },
      select: { id: true, type: true, targetServerId: true, payload: true },
    });
    expect(mocks.listJobEvents).toHaveBeenCalledWith({ jobId: "job-1", limit: undefined, beforeId: undefined });
  });

  it("lets administrators viewing all customers inspect any job", async () => {
    mocks.requireApiPermission.mockResolvedValueOnce({ session: { userId: "admin-1", roles: ["admin"], currentTeamId: null } });
    const response = await route.GET(new Request("http://local/api/jobs/job-1/events"), { params: Promise.resolve({ id: "job-1" }) });
    expect(response.status).toBe(200);
    expect(mocks.jobFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "job-1", team: { isNot: { deletedAt: { not: null } } } },
    }));
  });

  it("passes a valid limit through and rejects a non-numeric one with 400", async () => {
    const ok = await route.GET(
      new Request("http://local/api/jobs/job-1/events?limit=25"),
      { params: Promise.resolve({ id: "job-1" }) },
    );
    expect(ok.status).toBe(200);
    expect(mocks.listJobEvents).toHaveBeenCalledWith({ jobId: "job-1", limit: 25, beforeId: undefined });

    mocks.listJobEvents.mockClear();
    // Previously `?limit=abc` was silently clamped to 100; a broken query string
    // now gets the same 400 as every other list route.
    const bad = await route.GET(
      new Request("http://local/api/jobs/job-1/events?limit=abc"),
      { params: Promise.resolve({ id: "job-1" }) },
    );
    expect(bad.status).toBe(400);
    expect(mocks.listJobEvents).not.toHaveBeenCalled();
  });

  it("still treats an empty ?limit= as absent", async () => {
    const response = await route.GET(
      new Request("http://local/api/jobs/job-1/events?limit="),
      { params: Promise.resolve({ id: "job-1" }) },
    );
    expect(response.status).toBe(200);
    expect(mocks.listJobEvents).toHaveBeenCalledWith({ jobId: "job-1", limit: undefined, beforeId: undefined });
  });

  it("returns not found without leaking events when the scoped job is inaccessible", async () => {
    mocks.jobFindFirst.mockResolvedValueOnce(null);
    const response = await route.GET(new Request("http://local/api/jobs/other/events"), { params: Promise.resolve({ id: "other" }) });
    expect(response.status).toBe(404);
    expect(mocks.listJobEvents).not.toHaveBeenCalled();
  });
});
