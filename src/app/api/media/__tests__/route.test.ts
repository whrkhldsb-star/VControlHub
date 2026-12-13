import { describe, expect, it, vi } from "vitest";

const {
  requireApiPermissionMock,
  listMediaItemsMock,
  scanMediaFromFileEntriesMock,
  indexFolders, enqueue, status,
} = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  listMediaItemsMock: vi.fn(),
  scanMediaFromFileEntriesMock: vi.fn(),
  indexFolders: vi.fn(), enqueue: vi.fn(), status: vi.fn(),
}));

vi.mock("@/lib/media/scan-job", () => ({ admitLegacyMediaScan: vi.fn(async () => async () => undefined), enqueueMediaScan: enqueue, mediaScanStatus: status }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn() }));
vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));

vi.mock("@/lib/media/service", () => ({
  listMediaPage: listMediaItemsMock,
  MEDIA_MAX_PAGE_SIZE: 200,
  scanMediaFromFileEntries: scanMediaFromFileEntriesMock,
  indexMediaSourceFolders: indexFolders,
}));

import { GET, POST } from "../route";

const session = { userId: "u_1", username: "alice" };

describe("/api/media", () => {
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

  it("scans media with media manage permission and authenticated user id", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValueOnce({ session });
    scanMediaFromFileEntriesMock.mockResolvedValueOnce({ scanned: 2 });

    const response = await POST(
      new Request("https://example.com/api/media", { method: "POST" }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(requireApiPermissionMock).toHaveBeenCalledWith("media:manage");
    // The scan indexes the storage folders (subfolders included) first, unless asked not to (S3-P1-6).
    expect(scanMediaFromFileEntriesMock).toHaveBeenCalledWith("u_1", expect.anything(), { indexFolders: true });
    expect(body).toEqual({ scanned: 2 });
  });

  it("returns how far the folder indexing got, and scans the existing index only with ?index=0", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValue({ session });
    const indexing = { nodes: 1, directories: 2000, created: 40, updated: 0, deleted: 0, errors: [], errorCount: 0, partial: true, reasons: ["directoryLimit"] };
    indexFolders.mockResolvedValueOnce(indexing);
    const split = await POST(new Request("https://example.com/api/media?scan=0", { method: "POST" }));
    expect(await split.json()).toEqual({ stage: "index", indexing });
    expect(scanMediaFromFileEntriesMock).not.toHaveBeenCalled();
    scanMediaFromFileEntriesMock.mockResolvedValueOnce({ scanned: 5, upserted: 5, removed: 0, indexing });

    const response = await POST(new Request("https://example.com/api/media", { method: "POST" }));
    // The page needs `partial` to say the library may be incomplete.
    expect(await response.json()).toMatchObject({ scanned: 5, indexing: { partial: true, directories: 2000, reasons: ["directoryLimit"] } });

    scanMediaFromFileEntriesMock.mockResolvedValueOnce({ scanned: 5, upserted: 0, removed: 0 });
    await POST(new Request("https://example.com/api/media?index=0", { method: "POST" }));
    expect(scanMediaFromFileEntriesMock).toHaveBeenLastCalledWith("u_1", expect.anything(), { indexFolders: false });
  });

  it("only admits on POST and reads persisted status under media management permission", async () => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValue({ session });
    enqueue.mockResolvedValue({ id: "j", status: "PENDING" });
    status.mockResolvedValue({ id: "j", status: "RUNNING", stage: "indexing" });
    const response = await POST(new Request("https://example.com/api/media?job=1&nodeId=n", { method: "POST" }));
    expect(response.status).toBe(202);
    expect(enqueue).toHaveBeenCalledWith(session, "n", null);
    expect(scanMediaFromFileEntriesMock).not.toHaveBeenCalled();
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
