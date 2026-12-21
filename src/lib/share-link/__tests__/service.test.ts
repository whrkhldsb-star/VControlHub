/** @vitest-environment node */
import { describe, expect, it, vi, beforeEach } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    shareLink: { create: vi.fn(), count: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    shareAccessLog: { create: vi.fn() },
    fileEntry: { findFirst: vi.fn(), findMany: vi.fn() },
    storageNode: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    team: { findUnique: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: (session: { roles?: string[] }, perm: string) => {
    if (perm === "share:manage") {
      return Array.isArray(session.roles) && (session.roles.includes("admin") || session.roles.includes("storage_manager"));
    }
    return true;
  },
}));
vi.mock("@/lib/storage/access-control", () => ({
  assertStorageAccess: vi.fn(async () => ({ allowed: true })),
  releaseStorageQuotaGuard: vi.fn(async () => undefined),
}));

const { assertShareTargetNotDeleted, createShareLink, createShareLinkFromFileEntry, listShareLinkPage, normalizeSharePath, releaseShareQuotaClaim, resolveShareToken, revokeShareLink } = await import("../service");

describe("share link service", () => {
  beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.user.findUnique.mockResolvedValue({ id: "owner", username: "owner", roles: [{ role: { key: "admin" } }] });
  mockPrisma.team.findUnique.mockResolvedValue({ deletedAt: null });
  mockPrisma.fileEntry.findFirst.mockResolvedValue(null);
  mockPrisma.$executeRaw.mockResolvedValue(1);
  mockPrisma.$transaction.mockImplementation(fn => Array.isArray(fn) ? Promise.all(fn) : fn(mockPrisma));
  mockPrisma.$queryRaw.mockResolvedValue([{ id: "node1", teamId: "team-1" }]);
  // A share belongs to its storage node's customer (service-owner.test.ts).
  mockPrisma.storageNode.findUnique.mockResolvedValue({ teamId: "team-1" });
  });

  it("creates a share token but stores only its hash", async () => {
    mockPrisma.shareLink.create.mockImplementation(async ({ data }: any) => ({ id: "share1", ...data, createdAt: new Date(), updatedAt: new Date() }));

    const result = await createShareLink({
      session: { userId: "u1", username: "alice", roles: ["storage_manager"], mustChangePassword: false, currentTeamId: null },
      storageNodeId: "node1",
      path: "docs/report.pdf",
      entryType: "FILE",
      expiresInHours: 24,
    });

    expect(result.token).toHaveLength(48);
    expect(mockPrisma.shareLink.create.mock.calls[0]![0]!.data.tokenHash).not.toBe(result.token);
    expect(mockPrisma.shareLink.create.mock.calls[0]![0]!.data.path).toBe("docs/report.pdf");
  });

  it("discards an in-flight share if its root changed before insert", async () => {
    mockPrisma.storageNode.findUnique.mockResolvedValueOnce({ teamId: "team-1", basePath: "/old" });
    mockPrisma.$queryRaw.mockResolvedValue([{ id: "node1", teamId: "team-1", basePath: "/new" }]);
    await expect(createShareLink({
      session: { userId: "u1", username: "alice", roles: ["operator"], mustChangePassword: false, currentTeamId: "team-1" },
      storageNodeId: "node1", path: "a.txt",
    })).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.shareLink.create).not.toHaveBeenCalled();
  });

  it("says in words why a share outside the caller's path grants is refused", async () => {
    // The decision's reason is a code for programs ("no_access"). It was thrown as the message, so the share
    // dialog showed the code itself.
    const { assertStorageAccess } = await import("@/lib/storage/access-control");
    vi.mocked(assertStorageAccess).mockResolvedValueOnce({ allowed: false, reason: "no_access" });
    const attempt = createShareLink({
      session: { userId: "u1", username: "alice", roles: ["operator"], mustChangePassword: false, currentTeamId: null },
      storageNodeId: "node1",
      path: "private/report.pdf",
    });
    await expect(attempt).rejects.toThrow("没有此存储节点或路径的访问授权");
    expect(mockPrisma.shareLink.create).not.toHaveBeenCalled();
  });

  it("treats a file as deleted when it or any folder above it is in the trash", async () => {
    mockPrisma.fileEntry.findFirst.mockResolvedValueOnce({ id: "trashed-folder" });
    await expect(assertShareTargetNotDeleted("node1", "docs/old/report.pdf", "SFTP")).rejects.toThrow();
    expect(mockPrisma.fileEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { storageNodeId: "node1", relativePath: { in: ["docs", "docs/old", "docs/old/report.pdf"] }, isDeleted: true },
    }));

    mockPrisma.fileEntry.findFirst.mockResolvedValueOnce(null);
    await expect(assertShareTargetNotDeleted("node1", "docs/report.pdf", "SFTP")).resolves.toBeUndefined();
  });

  it.each(["LOCAL", "SFTP"])("checks Windows ancestors and private names on %s case-insensitively", async (driver) => {
    const remoteWindows = driver === "SFTP";
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue(remoteWindows ? "linux" : "win32");
    try {
      mockPrisma.fileEntry.findFirst.mockResolvedValueOnce({ id: "DeletedFolder" });
      await expect(assertShareTargetNotDeleted("node1", "Docs/OLD/file.txt", driver, remoteWindows)).rejects.toMatchObject({ status: 404 });
      expect(mockPrisma.fileEntry.findFirst.mock.lastCall?.[0].where.relativePath).toEqual({
        in: ["Docs", "Docs/OLD", "Docs/OLD/file.txt"], mode: "insensitive",
      });
      mockPrisma.fileEntry.findFirst.mockClear();
      await expect(assertShareTargetNotDeleted("node1", "Docs/.VCONTROLHUB-WEBDAV-test.STAGED/file.txt", driver, remoteWindows)).rejects.toMatchObject({ status: 404 });
      expect(mockPrisma.fileEntry.findFirst).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  it("rejects download-only controls on metadata-only shares", async () => {
    const base: Omit<Parameters<typeof createShareLink>[0], "maxDownloads" | "password"> = {
      session: { userId: "u1", username: "alice", roles: ["storage_manager"], mustChangePassword: false, currentTeamId: null },
      storageNodeId: "node1",
      path: "docs/report.pdf",
      entryType: "FILE" as const,
      permissionLevel: "preview" as const,
    };

    // The sentence lived in the Shares page dictionary only: the service answered with the key itself.
    await expect(createShareLink({ ...base, maxDownloads: 1 })).rejects.toThrow("仅查看模式不支持访问密码或最大下载次数");
    await expect(createShareLink({ ...base, password: "secret" })).rejects.toThrow("仅查看模式不支持访问密码或最大下载次数");
    expect(mockPrisma.shareLink.create).not.toHaveBeenCalled();
  });

  it("pages the share list with a stable order, a real total and no secret columns", async () => {
    mockPrisma.shareLink.findMany.mockResolvedValueOnce([]);
    mockPrisma.shareLink.count.mockResolvedValueOnce(205);

    const result = await listShareLinkPage({ userId: "u1", roles: ["operator"], currentTeamId: "team-1" }, { page: 3, pageSize: 50 });

    expect(result).toMatchObject({ total: 205, page: 3, pageSize: 50 });
    const query = mockPrisma.shareLink.findMany.mock.calls[0]![0];
    expect(query).toMatchObject({ orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: 100, take: 50 });
    expect(query.select).not.toHaveProperty("passwordHash");
    expect(query.select).not.toHaveProperty("tokenHash");
    expect(mockPrisma.shareLink.count).toHaveBeenCalledWith({ where: query.where });
  });

  it("searches the share list for the text typed, not for its LIKE wildcards", async () => {
    // contains does not escape % and _: a search for "100%" matched everything and "a_b" matched "axb".
    mockPrisma.shareLink.findMany.mockResolvedValueOnce([]);
    mockPrisma.shareLink.count.mockResolvedValueOnce(0);

    await listShareLinkPage({ userId: "u1", roles: ["operator"], currentTeamId: "team-1" }, { q: "100%_a" });

    const where = JSON.stringify(mockPrisma.shareLink.findMany.mock.calls[0]![0].where);
    expect(where).toContain('"contains":"100\\\\%\\\\_a"');
    expect(where).not.toContain('"contains":"100%_a"');
  });

  it("normalizes share paths and rejects traversal or unsafe absolute paths", () => {
    expect(normalizeSharePath("/docs//report.pdf")).toBe("docs/report.pdf");
    expect(normalizeSharePath("docs\\nested\\report.pdf")).toBe("docs/nested/report.pdf");
    for (const padded of ["docs/ secret.txt", "docs/ /secret.txt", "docs / sub /x.txt"]) {
      expect(() => normalizeSharePath(padded)).toThrow(/安全相对路径/);
    }
    expect(() => normalizeSharePath("docs/ ../secret.txt")).toThrow(/安全相对路径/);
    expect(() => normalizeSharePath("../secret.txt")).toThrow(/安全相对路径/);
    expect(() => normalizeSharePath("docs/../../secret.txt")).toThrow(/安全相对路径/);
    expect(() => normalizeSharePath("C:\\secret.txt")).toThrow(/安全相对路径/);
    expect(() => normalizeSharePath("//server/share.txt")).toThrow(/安全相对路径/);
    expect(() => normalizeSharePath("docs/\u0000secret.txt")).toThrow(/安全相对路径/);
  });

  it.each(["docs/ report.pdf", "docs/report.pdf ", "docs//report.pdf", "docs\\report.pdf"])("refuses to rewrite legacy entry path %j when sharing by id", async (relativePath) => {
    mockPrisma.fileEntry.findFirst.mockResolvedValueOnce({ id: "old", storageNodeId: "node", relativePath });
    await expect(createShareLinkFromFileEntry({
      session: { userId: "u1", username: "alice", roles: ["operator"], mustChangePassword: false, currentTeamId: "team_a" },
      fileEntryId: "old",
    })).rejects.toMatchObject({ name: "ValidationError" });
    expect(mockPrisma.shareLink.create).not.toHaveBeenCalled();
  });

  it("rejects expired public share tokens", async () => {
    mockPrisma.shareLink.findUnique.mockResolvedValue({ id: "share1", storageNode: { driver: "LOCAL" }, tokenHash: "x", expiresAt: new Date("2020-01-01T00:00:00Z"), revokedAt: null });
    await expect(resolveShareToken("abc")).rejects.toThrow();
  });

  it("rejects a valid token when its indexed target is in the recycle bin", async () => {
    mockPrisma.shareLink.findUnique.mockResolvedValue({
    id: "share-deleted", storageNode: { driver: "LOCAL" },
    storageNodeId: "node1",
    path: "docs/deleted.txt",
    expiresAt: null,
    revokedAt: null,
    });
    mockPrisma.fileEntry.findFirst.mockResolvedValueOnce({ isDeleted: true });

    await expect(resolveShareToken("abc")).rejects.toThrow();
    expect(mockPrisma.shareLink.update).not.toHaveBeenCalled();
  });

  it("rejects password-protected shares when no password provided", async () => {
    const { hashSharePassword } = await import("../service");
    mockPrisma.shareLink.findUnique.mockResolvedValue({ id: "share1", createdBy: "owner", storageNode: { driver: "LOCAL" }, tokenHash: "x", expiresAt: null, revokedAt: null, maxDownloads: null, accessCount: 0, passwordHash: await hashSharePassword("s3cret") });
    await expect(resolveShareToken("abc")).rejects.toThrow();
  });

  it("rejects password-protected shares with wrong password", async () => {
    const { hashSharePassword } = await import("../service");
    mockPrisma.shareLink.findUnique.mockResolvedValue({ id: "share1", createdBy: "owner", storageNode: { driver: "LOCAL" }, tokenHash: "x", expiresAt: null, revokedAt: null, maxDownloads: null, accessCount: 0, passwordHash: await hashSharePassword("s3cret") });
    await expect(resolveShareToken("abc", "wrong")).rejects.toThrow();
  });

  it("does not open a protected share for a grant that names the share but no password", async () => {
    const { hashSharePassword } = await import("../service");
    const { SharePasswordRequiredError } = await import("../download-accounting");
    mockPrisma.shareLink.findUnique.mockResolvedValue({ id: "share1", createdBy: "owner", storageNode: { driver: "LOCAL" }, tokenHash: "x", expiresAt: null, revokedAt: null, maxDownloads: null, accessCount: 0, passwordHash: await hashSharePassword("s3cret"), permissionLevel: "download" });
    await expect(resolveShareToken("abc", undefined, undefined, { authorizedShareId: "share1" })).rejects.toBeInstanceOf(SharePasswordRequiredError);
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("allows password-protected shares with correct password", async () => {
    const { hashSharePassword } = await import("../service");
    mockPrisma.shareLink.findUnique.mockResolvedValue({ id: "share1", createdBy: "owner", storageNode: { driver: "LOCAL" }, tokenHash: "x", expiresAt: null, revokedAt: null, maxDownloads: null, accessCount: 0, passwordHash: await hashSharePassword("s3cret") });
    mockPrisma.shareLink.update.mockResolvedValue({ id: "share1" });
    mockPrisma.shareAccessLog.create.mockResolvedValue({ id: "log1" });
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ path: "moved/file" }]);
    const result = await resolveShareToken("abc", "s3cret");
    expect(result.path).toBe("moved/file");
    expect(result.id).toBe("share1");
    expect(mockPrisma.$queryRaw.mock.lastCall![0].values).toEqual(["share1"]);
    expect(mockPrisma.shareAccessLog.create).not.toHaveBeenCalled();
  });

  it("checks a download without counting or logging it when asked not to claim (HEAD)", async () => {
    mockPrisma.shareLink.findUnique.mockResolvedValue({ id: "share-head", createdBy: "owner", storageNode: { driver: "LOCAL" }, tokenHash: "x", expiresAt: null, revokedAt: null, maxDownloads: 1, accessCount: 0, passwordHash: null, permissionLevel: "download" });
    const result = await resolveShareToken("abc", undefined, undefined, { claimDownload: false });
    expect(result.id).toBe("share-head");
    expect(mockPrisma.$executeRaw).not.toHaveBeenCalled();
    expect(mockPrisma.shareLink.update).not.toHaveBeenCalled();
    expect(mockPrisma.shareAccessLog.create).not.toHaveBeenCalled();
    // A used-up link still says so.
    mockPrisma.shareLink.findUnique.mockResolvedValue({ id: "share-head", createdBy: "owner", storageNode: { driver: "LOCAL" }, tokenHash: "x", expiresAt: null, revokedAt: null, maxDownloads: 1, accessCount: 1, passwordHash: null, permissionLevel: "download" });
    await expect(resolveShareToken("abc", undefined, undefined, { claimDownload: false })).rejects.toThrow();
  });

  it("records view access logs for peekShareToken without incrementing download count", async () => {
    const { peekShareToken } = await import("../service");
    mockPrisma.shareLink.findUnique.mockResolvedValue({
      id: "share-view",
      createdBy: "owner",
      tokenHash: "x",
      expiresAt: null,
      revokedAt: null,
      passwordHash: null,
      permissionLevel: "download",
      storageNode: { id: "node1" },
    });
    mockPrisma.shareAccessLog.create.mockResolvedValue({ id: "log-view" });
    const result = await peekShareToken("abc", { ip: "203.0.113.9", userAgent: "vitest" });
    expect(result.id).toBe("share-view");
    expect(mockPrisma.shareLink.update).not.toHaveBeenCalled();
    expect(mockPrisma.shareAccessLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          shareLinkId: "share-view",
          action: "view",
          ip: "203.0.113.9",
          userAgent: "vitest",
        }),
      }),
    );
  });

  it("rejects legacy or malformed password hashes after the migration window", async () => {
    mockPrisma.shareLink.findUnique.mockResolvedValue({
      id: "share-legacy", storageNode: { driver: "LOCAL" },
      createdBy: "owner",
      tokenHash: "x",
      expiresAt: null,
      revokedAt: null,
      maxDownloads: null,
      accessCount: 0,
      passwordHash: "a".repeat(64),
    });
    await expect(resolveShareToken("abc", "legacy-pass")).rejects.toThrow();
  });

  it("rejects file entries outside team scope when creating from fileEntryId", async () => {
    mockPrisma.fileEntry.findFirst.mockResolvedValueOnce(null);
    await expect(
      createShareLinkFromFileEntry({
        session: { userId: "u1", username: "alice", roles: ["operator"], mustChangePassword: false, currentTeamId: "team_a" },
        fileEntryId: "file_foreign",
      }),
    ).rejects.toThrow();
    expect(mockPrisma.shareLink.create).not.toHaveBeenCalled();
  });

  it("revokes only shares matching ownership and teamWhere when session provided", async () => {
    mockPrisma.shareLink.findFirst.mockResolvedValueOnce({ id: "share1" });
    mockPrisma.shareLink.update.mockResolvedValueOnce({ id: "share1", revokedAt: new Date() });
    const session = { userId: "u1", roles: ["operator"] as const, currentTeamId: "team_a" };
    await revokeShareLink("share1", "u1", session as any);
    expect(mockPrisma.shareLink.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "share1", createdBy: "u1" }),
      }),
    );
  });

  it("allows share:manage to revoke team shares without createdBy filter", async () => {
    mockPrisma.shareLink.findFirst.mockResolvedValueOnce({ id: "share_other" });
    mockPrisma.shareLink.update.mockResolvedValueOnce({ id: "share_other", revokedAt: new Date() });
    const session = { userId: "admin1", roles: ["admin"] as const, currentTeamId: "team_a" };
    await revokeShareLink("share_other", "admin1", session as any);
    const where = mockPrisma.shareLink.findFirst.mock.calls[0]![0]!.where;
    expect(mockPrisma.shareLink.update).toHaveBeenCalledWith(expect.objectContaining({ select: { id: true, revokedAt: true } }));
    expect(where.id).toBe("share_other");
    expect(where.createdBy).toBeUndefined();
  });

  it("redacts path and directory for password-locked peek without password", async () => {
    const { peekShareToken, hashSharePassword } = await import("../service");
    const { sharePasswordFingerprint } = await import("../download-ticket");
    const passwordHash = await hashSharePassword("s3cret");
    mockPrisma.shareLink.findUnique.mockResolvedValue({
      id: "share-locked",
      createdBy: "owner",
      tokenHash: "x",
      expiresAt: null,
      revokedAt: null,
      passwordHash,
      permissionLevel: "download",
      entryType: "DIRECTORY",
      name: "Secret folder",
      path: "private/docs",
      storageNodeId: "node1",
      storageNode: { id: "node1", name: "prod-node", driver: "SFTP" },
    });
    mockPrisma.shareAccessLog.create.mockResolvedValue({ id: "log-view" });
    const result = await peekShareToken("abc", { ip: "203.0.113.9" });
    expect(result.hasPassword).toBe(true);
    expect((result as { locked?: boolean }).locked).toBe(true);
    expect(result.path).toBe("");
    expect(result.storageNode?.name).not.toBe("prod-node");
    const authorizedPasswordFingerprint = sharePasswordFingerprint(passwordHash);
    const wrongTicket = await peekShareToken("abc", { authorizedShareId: "different-share", authorizedPasswordFingerprint });
    expect(wrongTicket.locked).toBe(true);
    // A ticket for this share names the password it was issued for; without that it opens nothing.
    expect((await peekShareToken("abc", { authorizedShareId: "share-locked" })).locked).toBe(true);
    const validTicket = await peekShareToken("abc", { authorizedShareId: "share-locked", authorizedPasswordFingerprint });
    expect(validTicket.locked).toBe(false);
    expect(validTicket.storageNode?.name).toBe("prod-node");
  });

  it("claims maxDownloads atomically on the locked share", async () => {
    mockPrisma.shareLink.findUnique.mockResolvedValue({
      id: "share-quota",
      createdBy: "owner",
      storageNode: { driver: "LOCAL" },
      tokenHash: "x",
      expiresAt: null,
      revokedAt: null,
      maxDownloads: 2,
      accessCount: 0,
      passwordHash: null,
      permissionLevel: "download",
    });
    mockPrisma.shareAccessLog.create.mockResolvedValue({ id: "log1" });
    const result = await resolveShareToken("abc");
    expect(result.id).toBe("share-quota");
    const [query] = mockPrisma.$queryRaw.mock.lastCall!;
    expect(query.values).toEqual(["share-quota"]);
    expect(query.sql).toContain('c."accessCount" < c."maxDownloads"');
  });

  it.each([null, 2])("requires a still-live expiry when claiming a share with limit %s", async (maxDownloads) => {
    const expiresAt = new Date(Date.now() + 60_000);
    mockPrisma.shareLink.findUnique.mockResolvedValueOnce({ id: "race", createdBy: "owner", storageNode: { driver: "LOCAL" }, path: "a", maxDownloads, accessCount: 0, expiresAt, revokedAt: null });
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    await expect(resolveShareToken("abc")).rejects.toThrow();
    const [query] = mockPrisma.$queryRaw.mock.lastCall!;
    expect(query.sql).toContain('c."revokedAt" IS NULL');
    expect(query.sql).toContain('c."expiresAt" > (clock_timestamp()');
    expect(mockPrisma.shareAccessLog.create).not.toHaveBeenCalled();
  });

  it("rejects an unlimited download revoked between lookup and claim", async () => {
    mockPrisma.shareLink.findUnique.mockResolvedValueOnce({ id: "share", createdBy: "owner", storageNode: { driver: "LOCAL" }, path: "docs/a", revokedAt: null, maxDownloads: null });
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    await expect(resolveShareToken("abc")).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.shareAccessLog.create).not.toHaveBeenCalled();
  });

  it("requires a live share in the final directory listing query", async () => {
    const { listShareDirectoryFiles } = await import("../service");
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    await listShareDirectoryFiles({ id: "share", entryType: "DIRECTORY", path: "docs", storageNodeId: "node" });
    const [query] = mockPrisma.$queryRaw.mock.lastCall!;
    expect(query.sql).toContain('s."revokedAt" IS NULL');
    expect(query.sql).toContain('s."storageNodeId" = e."storageNodeId"');
    expect(query.values).toContain("share");
  });

  it.each([null, "removed-owner"])("requires a live creator before a ticket or quota is accepted (%s)", async createdBy => {
    mockPrisma.shareLink.findUnique.mockResolvedValueOnce({ id: "share", storageNode: { driver: "LOCAL" }, path: "docs/a", createdBy });
    if (createdBy) mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    await expect(resolveShareToken("abc", undefined, undefined, { authorizedShareId: "share" })).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("uses the creator's current storage decision for the shared path", async () => {
    const { assertStorageAccess } = await import("@/lib/storage/access-control");
    mockPrisma.shareLink.findUnique.mockResolvedValue({ id: "share", storageNode: { driver: "LOCAL" }, storageNodeId: "n", path: "docs/a", createdBy: "owner" });
    await expect(resolveShareToken("abc", undefined, undefined, { claimDownload: false })).resolves.toMatchObject({ id: "share" });
    expect(assertStorageAccess).toHaveBeenCalledWith({ session: expect.objectContaining({ userId: "owner" }), operation: "read", storageNodeId: "n", relativePath: "docs/a" });
    vi.mocked(assertStorageAccess).mockResolvedValueOnce({ allowed: false, reason: "no_access" });
    await expect(resolveShareToken("abc")).rejects.toMatchObject({ status: 404 });
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("refunds only the named delivery receipt while it remains chargeable", async () => {
    await releaseShareQuotaClaim("share-quota", "receipt");
    const [sql, ...values] = mockPrisma.$executeRaw.mock.lastCall!;
    expect(values).toEqual(["receipt", "share-quota"]);
    expect(sql.join("?")).toContain("AND action = 'download' RETURNING");
  });

});
