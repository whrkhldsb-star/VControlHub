import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireApiPermissionMock,
  readDownloadForShare,
  createShareLinkMock,
  createShareLinkFromFileEntryMock,
  createShareLinksFromFileEntriesMock,
  auditUserActionMock,
  listShareLinkPageMock,
  revokeShareLinkMock,
} = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  readDownloadForShare: vi.fn(),
  createShareLinkMock: vi.fn(),
  createShareLinkFromFileEntryMock: vi.fn(),
  createShareLinksFromFileEntriesMock: vi.fn(),
  auditUserActionMock: vi.fn(),
  listShareLinkPageMock: vi.fn(),
  revokeShareLinkMock: vi.fn(),
}));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));
vi.mock("@/lib/share-link/service", () => ({
  createShareLink: createShareLinkMock,
  createShareLinkFromFileEntry: createShareLinkFromFileEntryMock,
  createShareLinksFromFileEntries: createShareLinksFromFileEntriesMock,
  listShareLinkPage: listShareLinkPageMock,
  SHARE_LINK_MAX_PAGE_SIZE: 200,
  SHARE_LINK_STATUS_FILTERS: ["active", "expired", "revoked"],
  revokeShareLink: revokeShareLinkMock,
}));

vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: auditUserActionMock }));
vi.mock("@/lib/downloads/service", () => ({ readDownloadForShare }));

import { DELETE, GET, POST } from "../route";

const session = {
  userId: "u_1",
  username: "alice",
  roles: ["admin"],
  mustChangePassword: false,
  currentTeamId: "team_1",
};

function postShare(body: unknown) {
  return new Request("https://example.com/api/share-links", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/share-links", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValue({ session });
    listShareLinkPageMock.mockResolvedValue({ shares: [{ id: "share_1" }], total: 1, page: 1, pageSize: 200 });
    revokeShareLinkMock.mockResolvedValue({
      id: "share_1",
      revokedAt: new Date().toISOString(),
    });
    createShareLinkMock.mockResolvedValue({
      share: { id: "share_1", path: "docs/report.pdf" },
      token: "public-token",
    });
    createShareLinkFromFileEntryMock.mockResolvedValue({
      share: { id: "share_2", path: "uploads/photo.jpg" },
      token: "entry-token",
    });
  });

  it("lists share links with share read permission", async () => {
    const response = await GET(
      new Request("https://example.com/api/share-links"),
    );

    expect(response.status).toBe(200);
    expect(requireApiPermissionMock).toHaveBeenCalledWith("share:read");
    await expect(response.json()).resolves.toMatchObject({
      shares: [{ id: "share_1" }],
      total: 1,
    });
    expect(listShareLinkPageMock).toHaveBeenCalledWith(session, { pageSize: 200 });
  });

  it("passes page, status and search through to the paginated share query", async () => {
    const response = await GET(new Request("https://example.com/api/share-links?page=3&pageSize=50&status=active&q=report"));
    expect(response.status).toBe(200);
    expect(listShareLinkPageMock).toHaveBeenCalledWith(session, { page: 3, pageSize: 50, status: "active", q: "report" });
  });

  it("uses the same validated request UUID for submission and receipt lookup", async () => {
    const requestId = "38937580-0071-4d26-8b12-b36948c86c67";
    expect((await POST(postShare({ requestId, fileEntryId: "entry" }))).status).toBe(201);
    expect(createShareLinkFromFileEntryMock).toHaveBeenCalledWith(expect.objectContaining({ session, requestId }));
    await GET(new Request(`https://example.com/api/share-links?requestId=${requestId}`));
    expect(listShareLinkPageMock).toHaveBeenCalledWith(session, { requestId, pageSize: 200 });
    expect((await POST(postShare({ requestId: "invalid", fileEntryId: "entry" }))).status).toBe(400);
    expect(createShareLinkFromFileEntryMock).toHaveBeenCalledOnce();
  });

  it("creates file share links from storage payloads without requiring unrelated legacy resource fields", async () => {
    const response = await POST(
      postShare({
        storageNodeId: "node_1",
        path: "docs/report.pdf",
        entryType: "FILE",
        name: "季度报告.pdf",
        expiresInHours: 24,
      }),
    );

    expect(response.status).toBe(201);
    expect(requireApiPermissionMock).toHaveBeenCalledWith("share:create");
    await expect(response.json()).resolves.toMatchObject({
      token: "public-token",
    });
    expect(createShareLinkMock).toHaveBeenCalledWith({
      session,
      storageNodeId: "node_1",
      path: "docs/report.pdf",
      entryType: "FILE",
      name: "季度报告.pdf",
      expiresInHours: 24,
    });
  });

  it("resolves a completed download on the server, then uses indexed sharing with the selected policy", async () => {
    const downloadTarget = { storageNodeId: "drive", relativePath: "downloads/photo.jpg", entryType: "FILE" };
    readDownloadForShare.mockResolvedValueOnce(downloadTarget);
    const response = await POST(postShare({ downloadTaskId: "download", expiresInHours: 12, maxDownloads: 2 }));
    expect(response.status).toBe(201);
    expect(readDownloadForShare).toHaveBeenCalledWith(session, "download", expect.any(String));
    expect(createShareLinkFromFileEntryMock).toHaveBeenCalledWith({ session, downloadTarget, expiresInHours: 12, maxDownloads: 2 });
    expect(createShareLinkMock).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ token: "entry-token" });
  });

  it.each([{ fileEntryId: "a" }, { fileEntryIds: ["a"] }, { storageNodeId: "drive", path: "b" }, { entryType: "DIRECTORY" }])(
    "rejects a competing target on download shares (%j)", async target => {
      const response = await POST(postShare({ downloadTaskId: "d", ...target }));
      expect(response.status).toBe(400);
      expect(readDownloadForShare).not.toHaveBeenCalled();
      expect(createShareLinkFromFileEntryMock).not.toHaveBeenCalled();
    },
  );

  it("creates share links from real file-manager entries", async () => {
    const response = await POST(
      postShare({
        fileEntryId: "file_1",
        expiresInHours: 12,
      }),
    );

    expect(response.status).toBe(201);
    expect(requireApiPermissionMock).toHaveBeenCalledWith("share:create");
    await expect(response.json()).resolves.toMatchObject({
      token: "entry-token",
    });
    expect(createShareLinkFromFileEntryMock).toHaveBeenCalledWith({
      session,
      fileEntryId: "file_1",
      expiresInHours: 12,
    });
    expect(createShareLinkMock).not.toHaveBeenCalled();
  });

  // Several files selected in the drive: one request, one link each (the selection bar had no share action,
  // and one request per file runs into the write limit of 30 a minute).
  it("shares several file-manager entries in one request, with the quick expiry, and audits each link", async () => {
    createShareLinksFromFileEntriesMock.mockResolvedValue([
      { fileEntryId: "file_1", share: { id: "share_a", name: "a.pdf" }, token: "token-a" },
      { fileEntryId: "file_2", share: { id: "share_b", name: "b.pdf" }, token: "token-b" },
    ]);

    const response = await POST(postShare({ fileEntryIds: ["file_1", "file_2"], quick: true }));

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      shares: [
        { fileEntryId: "file_1", share: { id: "share_a", name: "a.pdf" }, token: "token-a" },
        { fileEntryId: "file_2", share: { id: "share_b", name: "b.pdf" }, token: "token-b" },
      ],
    });
    expect(createShareLinksFromFileEntriesMock).toHaveBeenCalledWith({ session, fileEntryIds: ["file_1", "file_2"], expiresInHours: 24 });
    expect(createShareLinkFromFileEntryMock).not.toHaveBeenCalled();
    expect(auditUserActionMock.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ["share-link.create", { shareId: "share_a" }],
      ["share-link.create", { shareId: "share_b" }],
    ]);
  });

  it("refuses more files than one request may share, and a file list beside a single target", async () => {
    const tooMany = await POST(postShare({ fileEntryIds: Array.from({ length: 51 }, (_, index) => `file_${index}`), quick: true }));
    expect(tooMany.status).toBe(400);

    for (const other of [{ fileEntryId: "file_2" }, { storageNodeId: "node_1", path: "docs/a.pdf" }]) {
      const both = await POST(postShare({ fileEntryIds: ["file_1"], ...other }));
      expect(both.status).toBe(400);
    }
    expect(createShareLinksFromFileEntriesMock).not.toHaveBeenCalled();
    expect(createShareLinkFromFileEntryMock).not.toHaveBeenCalled();
    expect(createShareLinkMock).not.toHaveBeenCalled();
  });

  it("still takes a file entry when a node and path are sent along with it", async () => {
    const response = await POST(postShare({ fileEntryId: "file_1", storageNodeId: "node_1", path: "docs/report.pdf" }));

    expect(response.status).toBe(201);
    expect(createShareLinkFromFileEntryMock).toHaveBeenCalledWith(expect.objectContaining({ fileEntryId: "file_1" }));
    expect(createShareLinkMock).not.toHaveBeenCalled();
  });

  it("gives file-manager quick shares a bounded default expiry", async () => {
    const response = await POST(postShare({ fileEntryId: "file_1", quick: true, expiresInHours: 720 }));

    expect(response.status).toBe(201);
    expect(createShareLinkFromFileEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        fileEntryId: "file_1",
        expiresInHours: 24,
      }),
    );
  });

  it("answers 400, not 500, for numbers and names the database cannot hold", async () => {
    for (const body of [
      { fileEntryId: "file_1", expiresInHours: 1e12 },
      { fileEntryId: "file_1", maxDownloads: 3_000_000_000 },
      { fileEntryId: "file_1", name: "n".repeat(300) },
    ]) {
      expect((await POST(postShare(body))).status).toBe(400);
    }
    expect(createShareLinkFromFileEntryMock).not.toHaveBeenCalled();
    expect(createShareLinkMock).not.toHaveBeenCalled();
  });

  it("rejects password and download limits for metadata-only shares", async () => {
    for (const conflicting of [{ password: "secret" }, { maxDownloads: 2 }]) {
      const response = await POST(
        postShare({
          storageNodeId: "node_1",
          path: "docs/report.pdf",
          permissionLevel: "preview",
          ...conflicting,
        }),
      );
      expect(response.status).toBe(400);
    }
    expect(createShareLinkMock).not.toHaveBeenCalled();
  });

  it("says in the caller's language why a body is refused", async () => {
    // The two refinements took their text when the module loaded, with no language named: always Chinese.
    const ask = async (locale: string, body: unknown) => {
      const request = postShare(body);
      request.headers.set("cookie", `vps-locale=${locale}`);
      const response = await POST(request);
      expect(response.status).toBe(400);
      return JSON.stringify(await response.json());
    };
    expect(await ask("en", {})).toContain("Select a file from the file manager");
    expect(await ask("zh", {})).toContain("请选择文件管理器中的文件");
    const conflicting = { storageNodeId: "node_1", path: "docs/report.pdf", permissionLevel: "preview", password: "secret" };
    expect(await ask("en", conflicting)).toContain("View-only shares cannot use an access password");
    expect(await ask("zh", conflicting)).toContain("仅查看模式不支持访问密码");
  });

  it("revokes share links with share manage permission", async () => {
    const response = await DELETE(
      new Request("https://example.com/api/share-links?id=share_1", {
        method: "DELETE",
      }),
    );

    expect(response.status).toBe(200);
    expect(requireApiPermissionMock).toHaveBeenCalledWith("share:manage");
    expect(revokeShareLinkMock).toHaveBeenCalledWith("share_1", "u_1", session);
  });
});
