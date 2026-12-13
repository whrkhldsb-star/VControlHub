import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, audit, guard } = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    db: {
      $queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
      shareLink: { findFirst: fn(), findMany: fn(), findUniqueOrThrow: fn(), updateMany: fn(), deleteMany: fn() },
      shareAccessLog: { findMany: fn() }, team: { findFirst: fn() },
      alertRule: { findFirst: fn(), findUnique: fn() },
      alertIncident: { findMany: fn() },
      mediaItem: { findMany: fn(), createMany: fn(), updateMany: fn(), deleteMany: fn() },
      fileEntry: { findMany: fn() },
      ticket: { findFirst: fn() },
      server: { findMany: fn() },
      commandRequest: { findMany: fn() },
      backupRecord: { findFirst: fn(), findUnique: fn(), updateMany: fn(), deleteMany: fn() },
      user: { count: fn(), findMany: fn() },
      job: { count: fn() },
      notification: { deleteMany: fn() },
      storageNode: { findMany: fn() },
      userStorageAccess: { findMany: fn() },
      deploymentRollbackRun: { findMany: fn() },
    },
    audit: vi.fn(),
    guard: { session: null as unknown },
  };
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/concurrency/advisory-lock", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>(),
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notification/email", () => ({ sendAlertEmail: vi.fn() }));
vi.mock("@/lib/notification/telegram", () => ({ sendAlertTelegram: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: audit, writeAuditLog: audit }));
// The real guard authenticates; here it only hands the handler the session under test.
vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: vi.fn(async (request: Request, options: { bodySchema?: { safeParse: (raw: unknown) => { success: boolean; data?: unknown } } }, handler: (context: unknown) => Promise<Response>) => {
    let body: unknown;
    if (options.bodySchema) {
      const parsed = options.bodySchema.safeParse(await request.clone().json().catch(() => undefined));
      if (!parsed.success) return Response.json({ error: "VALIDATION_FAILED" }, { status: 400 });
      body = parsed.data;
    }
    try {
      return await handler({ session: guard.session, body });
    } catch (error) {
      return Response.json({ error: (error as Error).message }, { status: (error as { status?: number }).status ?? 500 });
    }
  }),
}));
vi.mock("@/lib/settings/request-locale", () => ({ requestLocale: vi.fn(async () => "zh") }));
const { sharePreviewContentType, sharePreviewKind } = await import("@/lib/share-link/preview");
const { createShareDownloadTicket, readShareDownloadTicket, sharePasswordFingerprint } = await import("@/lib/share-link/download-ticket");
const shareService = await import("@/lib/share-link/service");
const shareLinksRoute = await import("@/app/api/share-links/route");

const ROOT = path.resolve(__dirname, "../../../..");
const text = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

const admin = { userId: "u_admin", roles: ["admin" as const], currentTeamId: null };
const customerManager = { userId: "u_ops", roles: ["operator" as const], currentTeamId: "team_a" };

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: typeof db) => unknown)(db) : Promise.all(arg as unknown[])));
});

describe("S3-4: a preview-only link shows its file in the browser", () => {
  it("previews what the browser can show without running it, as plain text where it is text", () => {
    expect(sharePreviewKind("photo.JPG")).toBe("image");
    expect(sharePreviewKind("clip.mp4")).toBe("video");
    expect(sharePreviewKind("talk.mp3")).toBe("audio");
    expect(sharePreviewKind("report.pdf")).toBe("pdf");
    expect(sharePreviewKind("page.html")).toBe("text");
    expect(sharePreviewKind("logo.svg")).toBeNull();
    expect(sharePreviewKind("archive.zip")).toBeNull();
    // A shared .html or .js is its source, never a page that runs.
    expect(sharePreviewContentType("page.html")).toBe("text/plain; charset=utf-8");
    expect(sharePreviewContentType("photo.png")).toBe("image/png");
  });

  it("serves it inline only, refuses anything else, and never counts it as a download", () => {
    const download = text("src/lib/share-link/download.ts");
    expect(download).toContain("if (previewOnly && (target.wantsArchive || !target.inline || !sharePreviewKind(");
    expect(download).toContain("if (!head && response.ok && !previewOnly) {");
    const page = text("src/app/share/[token]/page.tsx");
    expect(page).toContain("<SharePreview");
    expect(page).toContain("&inline=1");
  });
});

describe("S3-5: share links can be edited, and dead ones deleted", () => {
  it("ends every unlock made with a password that was changed", () => {
    const ticket = createShareDownloadTicket({ shareId: "s1", tokenHash: "h", passwordHash: "scrypt:aa:bb" });
    const grant = readShareDownloadTicket(ticket, "h");
    expect(grant).toEqual({ shareId: "s1", passwordFingerprint: sharePasswordFingerprint("scrypt:aa:bb") });
    expect(grant?.passwordFingerprint).not.toBe(sharePasswordFingerprint("scrypt:cc:dd"));
    // A ticket from before fingerprints carries none.
    expect(readShareDownloadTicket(createShareDownloadTicket({ shareId: "s1", tokenHash: "h" }), "h")?.passwordFingerprint).toBeNull();
  });

  it("changes an active link only, within the caller's customer and ownership", async () => {
    db.shareLink.findFirst.mockResolvedValueOnce({ id: "s1", revokedAt: null, expiresAt: null, permissionLevel: "download", name: "a", path: "docs/a.txt" });
    db.shareLink.updateMany.mockResolvedValueOnce({ count: 1 });
    db.shareLink.findUniqueOrThrow.mockResolvedValueOnce({ id: "s1", name: "Report", passwordHash: "scrypt:1:2" });
    const share = await shareService.updateShareLink("s1", { ...customerManager, roles: ["viewer"] as never }, { expiresInHours: 24, password: "new-secret", name: " Report " });
    expect(share).toEqual({ id: "s1", name: "Report", hasPassword: true });
    const lookup = db.shareLink.findFirst.mock.calls[0]![0];
    // Without share:manage only the caller's own links are in reach.
    expect(JSON.stringify(lookup.where)).toContain('"createdBy":"u_ops"');
    expect(JSON.stringify(lookup.where)).toContain('"teamId":"team_a"');
    const write = db.shareLink.updateMany.mock.calls[0]![0];
    expect(write.data).toMatchObject({ name: "Report", expiresAt: expect.any(Date) });
    expect(write.data.passwordHash).toMatch(/^scrypt:/);
    // Written only while still live: a revocation that came first stands.
    expect(JSON.stringify(write.where)).toContain('"revokedAt":null');

    db.shareLink.findFirst.mockResolvedValueOnce({ id: "s2", revokedAt: new Date(), expiresAt: null, permissionLevel: "download", name: "b", path: "b" });
    await expect(shareService.updateShareLink("s2", admin, { maxDownloads: 3 })).rejects.toMatchObject({ status: 400 });
    db.shareLink.findFirst.mockResolvedValueOnce({ id: "s3", revokedAt: null, expiresAt: null, permissionLevel: "preview", name: "c", path: "c" });
    await expect(shareService.updateShareLink("s3", admin, { password: "x" })).rejects.toMatchObject({ status: 400 });
  });

  it("deletes the record of a revoked or expired link, never of an active one", async () => {
    db.shareLink.deleteMany.mockResolvedValueOnce({ count: 1 });
    await expect(shareService.deleteShareLink("s1", admin)).resolves.toEqual({ id: "s1", deleted: true });
    expect(JSON.stringify(db.shareLink.deleteMany.mock.calls[0]![0].where)).toContain('"revokedAt":{"not":null}');

    db.shareLink.deleteMany.mockResolvedValueOnce({ count: 0 });
    db.shareLink.findFirst.mockResolvedValueOnce({ id: "live" });
    await expect(shareService.deleteShareLink("live", admin)).rejects.toMatchObject({ status: 400 });
  });

  it("cleans up every inactive link in batches", async () => {
    const links = [{ id: "a", teamId: "team_a" }, { id: "b", teamId: "team_a" }];
    db.shareLink.findMany.mockResolvedValueOnce(links).mockResolvedValueOnce(links);
    db.shareAccessLog.findMany.mockResolvedValue([]);
    db.team.findFirst.mockResolvedValue({ name: "Team A" });
    await expect(shareService.purgeInactiveShareLinks(customerManager, "expired")).rejects.toMatchObject({ status: 409 });
    const consent = await shareService.previewInactiveSharePurge(customerManager, "expired");
    expect(consent).toMatchObject({ links: 2, customers: 1, allCustomers: false, teamId: "team_a" });
    expect(db.shareLink.deleteMany).not.toHaveBeenCalled();
    db.shareLink.deleteMany.mockResolvedValueOnce({ count: 2 });
    await expect(shareService.purgeInactiveShareLinks(customerManager, "expired", consent)).resolves.toEqual({ deleted: 2, scope: "expired" });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ teamId: "team_a", action: "share-link.purge" }), db);
    expect(JSON.stringify(db.shareLink.findMany.mock.calls[0]![0].where)).toContain('"expiresAt":{"lte"');
  });

  it("edits through PATCH with share:manage and audits what changed, never the password", async () => {
    guard.session = admin;
    db.shareLink.findFirst.mockResolvedValueOnce({ id: "s1", revokedAt: null, expiresAt: null, permissionLevel: "download", name: "a", path: "a" });
    db.shareLink.updateMany.mockResolvedValueOnce({ count: 1 });
    db.shareLink.findUniqueOrThrow.mockResolvedValueOnce({ id: "s1", name: "a", passwordHash: null });
    const response = await shareLinksRoute.PATCH(new Request("https://hub.test/api/share-links", { method: "PATCH", body: JSON.stringify({ id: "s1", password: null, maxDownloads: null }) }));
    expect(response.status).toBe(200);
    expect(audit).toHaveBeenCalledWith("u_admin", "share-link.update", { shareId: "s1", maxDownloads: null, password: "removed" }, undefined, null);
    const empty = await shareLinksRoute.PATCH(new Request("https://hub.test/api/share-links", { method: "PATCH", body: JSON.stringify({ id: "s1" }) }));
    expect(empty.status).toBe(400);
  });
});
