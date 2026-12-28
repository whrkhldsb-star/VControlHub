import { describe, expect, it, vi } from "vitest";

const {
  requireApiPermissionMock,
  verifyApiToken,
  loadApiTokenOwnerSession,
  listMediaItemsMock,
  enqueue, status,
} = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  verifyApiToken: vi.fn(),
  loadApiTokenOwnerSession: vi.fn(),
  listMediaItemsMock: vi.fn(),
  enqueue: vi.fn(), status: vi.fn(),
}));

vi.mock("@/lib/media/scan-job", () => ({ enqueueMediaScan: enqueue, mediaScanStatus: status }));
vi.mock("@/lib/auth/api-token-verification", async original => ({
  ...await original<typeof import("@/lib/auth/api-token-verification")>(), verifyApiToken,
}));
vi.mock("@/lib/auth/owner-session", () => ({ loadApiTokenOwnerSession }));
vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));

vi.mock("@/lib/media/service", () => ({
  listMediaPage: listMediaItemsMock,
  MEDIA_MAX_PAGE_SIZE: 200,
}));

import { GET, POST } from "../route";

const session = { userId: "u_1", username: "alice" };

describe("/api/media", () => {
  it.each([false, true])("scans only with both media management and storage read (read granted=%s)", async readable => {
    vi.clearAllMocks();
    const scopes = readable ? ["media:manage", "read"] : ["media:manage"];
    verifyApiToken.mockResolvedValueOnce({ userId: "u_1", teamId: "team", tokenId: "token", scopes });
    loadApiTokenOwnerSession.mockResolvedValueOnce({ ...session, roles: ["admin"], currentTeamId: "team" });
    enqueue.mockResolvedValue({ id: "scan", status: "PENDING" });
    const response = await POST(new Request("https://example.com/api/media?job=1", {
      method: "POST", headers: { authorization: "Bearer whr_scan" },
    }));
    expect(response.status).toBe(readable ? 202 : 403);
    if (readable) {
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ roles: [], permissions: ["media:manage", "storage:read"] }), null, null);
    } else {
      expect(enqueue).not.toHaveBeenCalled();
    }
  });

  it("lists filtered media with storage read permission", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({ session });
    listMediaItemsMock.mockResolvedValueOnce({ media: [{ id: "m_1", mediaType: "image" }], total: 1, page: 1, pageSize: 200 });

    const response = await GET(
      new Request("https://example.com/api/media?type=image&q=cat&favorite=1&tag=demo"),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(requireApiPermissionMock).toHaveBeenCalledWith("storage:read");
    expect(listMediaItemsMock).toHaveBeenCalledWith({
      mediaType: "image",
      q: "cat",
      favorite: true,
      tag: "demo",
      session: expect.anything(),
      page: 1,
      pageSize: 200,
    });
    expect(body).toMatchObject({ media: [{ id: "m_1", mediaType: "image" }], total: 1, page: 1, pageSize: 200 });
  });

  it.each(["", "?scan=0", "?index=0"])("refuses a scan request that is not a job (%s) before anything starts", async (query) => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValue({ session });
    // A page from before scans became jobs waits for the result in this response: it gets an error, not a job.
    const response = await POST(new Request(`https://example.com/api/media${query}`, { method: "POST" }));
    expect(response.status).toBe(400);
    expect(requireApiPermissionMock).toHaveBeenCalledWith("media:manage");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("only admits on POST and reads persisted status under media management permission", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValue({ session });
    enqueue.mockResolvedValue({ id: "j", status: "PENDING" });
    status.mockResolvedValue({ id: "j", status: "RUNNING", stage: "indexing" });
    const response = await POST(new Request("https://example.com/api/media?job=1&nodeId=n", { method: "POST" }));
    expect(response.status).toBe(202);
    expect(enqueue).toHaveBeenCalledWith(session, "n", null);
    const poll = await GET(new Request("https://example.com/api/media?job=1&id=j"));
    expect(requireApiPermissionMock).toHaveBeenLastCalledWith("media:manage");
    expect(status).toHaveBeenCalledWith(session, "j");
    expect(await poll.json()).toMatchObject({ job: { stage: "indexing" } });
  });

  it("does not restore another customer's latest job into a stale tab", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValue({ session: { ...session, currentTeamId: "new-customer" } });
    const response = await GET(new Request("https://example.com/api/media?job=1&scope=all"));
    expect(response.status).toBe(409);
    expect(status).not.toHaveBeenCalled();

    // Concrete team "__ALL__" is distinct from explicit All ("all"), and malformed wire values conflict too.
    requireApiPermissionMock.mockResolvedValue({ session: { ...session, currentTeamId: null } });
    expect((await GET(new Request("https://example.com/api/media?job=1&scope=team:__ALL__"))).status).toBe(409);
    expect((await GET(new Request("https://example.com/api/media?job=1&scope=__ALL__"))).status).toBe(409);
    expect(status).not.toHaveBeenCalled();
  });
});
