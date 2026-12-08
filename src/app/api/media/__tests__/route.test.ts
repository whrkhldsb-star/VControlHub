import { describe, expect, it, vi } from "vitest";

const {
  requireApiPermissionMock,
  listMediaItemsMock,
  scanMediaFromFileEntriesMock,
} = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  listMediaItemsMock: vi.fn(),
  scanMediaFromFileEntriesMock: vi.fn(),
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({ tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined) }));
vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));

vi.mock("@/lib/media/service", () => ({
  listMediaPage: listMediaItemsMock,
  MEDIA_MAX_PAGE_SIZE: 200,
  scanMediaFromFileEntries: scanMediaFromFileEntriesMock,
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
    scanMediaFromFileEntriesMock.mockResolvedValueOnce({ scanned: 5, upserted: 5, removed: 0, indexing });

    const response = await POST(new Request("https://example.com/api/media", { method: "POST" }));
    // The page needs `partial` to say the library may be incomplete.
    expect(await response.json()).toMatchObject({ scanned: 5, indexing: { partial: true, directories: 2000, reasons: ["directoryLimit"] } });

    scanMediaFromFileEntriesMock.mockResolvedValueOnce({ scanned: 5, upserted: 0, removed: 0 });
    await POST(new Request("https://example.com/api/media?index=0", { method: "POST" }));
    expect(scanMediaFromFileEntriesMock).toHaveBeenLastCalledWith("u_1", expect.anything(), { indexFolders: false });
  });
});
