// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/db";

import { createShareLinkFromFileEntry, createShareLinksFromFileEntries, hashShareToken, listShareLinkPage, recordShareDownload, resolveShareToken, revokeShareLink } from "../service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

/**
 * 205 shares in one customer: the oldest is still active. It used to fall off
 * the fixed 200-row list; it must stay reachable by paging and by filters, and
 * the reported total must be the real count. Real PostgreSQL only.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("share list pagination", () => {
  const prefix = `share-page-${randomUUID()}`;
  const session = { userId: prefix, roles: ["operator" as const], currentTeamId: prefix };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
    await prisma.identityTemplate.create({ data: { id: prefix, name: prefix, permissions: ["storage:read", "share:create"] } });
    await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "not-a-login-hash", mustChangePassword: false,
      teamMembership: { create: { teamId: prefix, identityTemplateId: prefix } } } });
    await prisma.storageNode.create({ data: { id: prefix, name: prefix, driver: "LOCAL", basePath: "/nonexistent-share-fixture", teamId: prefix } });
    const base = Date.parse("2026-01-01T00:00:00Z");
    await prisma.shareLink.createMany({
      data: Array.from({ length: 205 }, (_, index) => ({
        tokenHash: `${prefix}-${index}`,
        storageNodeId: prefix,
        path: index === 0 ? "contracts/oldest-still-active.pdf" : `bulk/file-${index}.txt`,
        createdBy: prefix,
        teamId: prefix,
        createdAt: new Date(base + index * 60_000),
        // Everything newer than the oldest share is already revoked.
        revokedAt: index === 0 ? null : new Date(base + index * 60_000 + 1),
      })),
    });
  });

  it("commits one concurrent batch, never replays its tokens and finds its surviving records by request", async () => {
    const owner = { ...session, username: prefix, mustChangePassword: false, permissions: ["storage:read", "share:create"] as const };
    const requestId = randomUUID();
    const files = await prisma.fileEntry.createManyAndReturn({
      data: ["receipt-a", "receipt-b"].map(name => ({ name, relativePath: name, storageNodeId: prefix, entryType: "FILE" as const })),
    });
    try {
      const create = () => createShareLinksFromFileEntries({
        session: { ...owner, permissions: [...owner.permissions] }, requestId, fileEntryIds: files.map(file => file.id),
      });
      const attempts = await Promise.allSettled([create(), create()]);
      expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
      const failure = attempts.find(result => result.status === "rejected");
      expect(failure?.reason).toMatchObject({ status: 409, details: { shareRequestId: requestId } });
      const receipt = await listShareLinkPage(session, { requestId });
      expect(receipt.total).toBe(2);
      expect(receipt.shares).toHaveLength(2);
      expect(receipt.shares[0]).not.toHaveProperty("token");
      expect(receipt.shares[0]).not.toHaveProperty("tokenHash");
      expect((await listShareLinkPage({ ...session, userId: "another-user", roles: ["admin"] }, { requestId })).total).toBe(0);
      expect((await listShareLinkPage({ ...session, currentTeamId: null, roles: ["admin"] }, { requestId })).total).toBe(0);
      await prisma.shareLink.delete({ where: { id: receipt.shares.find(row => row.id.endsWith("-0"))!.id } });
      await expect(createShareLinkFromFileEntry({
        session: { ...owner, permissions: [...owner.permissions] }, requestId, fileEntryId: files[0]!.id,
      })).rejects.toMatchObject({ status: 409, details: { shareRequestId: requestId } });
      expect((await listShareLinkPage(session, { requestId })).total).toBe(1);
    } finally {
      await prisma.shareLink.deleteMany({ where: { storageNodeId: prefix, path: { in: files.map(file => file.relativePath) } } });
      await prisma.fileEntry.deleteMany({ where: { id: { in: files.map(file => file.id) } } });
    }
  });

  it("reports the real total and reaches the oldest share on the last page", async () => {
    const first = await listShareLinkPage(session, { pageSize: 50 });
    expect(first.total).toBe(205);
    expect(first.shares).toHaveLength(50);
    expect(first.shares.map((share) => share.path)).not.toContain("contracts/oldest-still-active.pdf");

    const last = await listShareLinkPage(session, { pageSize: 50, page: 5 });
    expect(last.shares).toHaveLength(5);
    expect(last.shares.at(-1)?.path).toBe("contracts/oldest-still-active.pdf");

    const seen = new Set<string>();
    for (let page = 1; page <= 5; page += 1) {
      for (const share of (await listShareLinkPage(session, { pageSize: 50, page })).shares) seen.add(share.id);
    }
    expect(seen.size).toBe(205);
  });

  it("filters by status and search before paging", async () => {
    const active = await listShareLinkPage(session, { status: "active" });
    expect(active.total).toBe(1);
    expect(active.shares[0]?.path).toBe("contracts/oldest-still-active.pdf");

    const revoked = await listShareLinkPage(session, { status: "revoked", pageSize: 10 });
    expect(revoked.total).toBe(204);

    const search = await listShareLinkPage(session, { q: "OLDEST" });
    expect(search.shares.map((share) => share.path)).toEqual(["contracts/oldest-still-active.pdf"]);
    expect((await listShareLinkPage(session, { q: prefix })).total).toBe(205); // creator username
  });

  it("does not show another customer's shares", async () => {
    const other = await listShareLinkPage({ userId: "someone", roles: ["operator"], currentTeamId: `${prefix}-other` });
    expect(other.total).toBe(0);
  });

  it("separates exhausted links from active ones before paging and gives revocation precedence", async () => {
    const where = { tokenHash: `${prefix}-0` };
    try {
      await prisma.shareLink.update({ where, data: { maxDownloads: 1, accessCount: 1 } });
      expect((await listShareLinkPage(session, { status: "active" })).total).toBe(0);
      expect((await listShareLinkPage(session, { status: "exhausted" })).total).toBe(1);
      await prisma.shareLink.update({ where, data: { revokedAt: new Date() } });
      expect((await listShareLinkPage(session, { status: "exhausted" })).total).toBe(0);
    } finally {
      await prisma.shareLink.update({ where, data: { maxDownloads: null, accessCount: 0, revokedAt: null } });
    }
  });

  it.each([
    { field: "revokedAt", maxDownloads: null },
    { field: "expiresAt", maxDownloads: null },
    { field: "expiresAt", maxDownloads: 2 },
  ] as const)("rechecks $field after a pending download count acquires the row lock (limit $maxDownloads)", async ({ field, maxDownloads }) => {
    const token = randomUUID();
    const share = await prisma.shareLink.create({ data: {
      storageNodeId: prefix, path: "queued.txt", createdBy: prefix, teamId: prefix, maxDownloads, tokenHash: hashShareToken(token),
    } });
    let claim: Promise<boolean> | undefined;
    try {
      await prisma.$transaction(async tx => {
        const [locker] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid FROM share_links WHERE id = ${share.id} FOR UPDATE`;
        claim = recordShareDownload({ id: share.id, storageNodeId: prefix, path: "queued.txt" }, randomUUID()).then(() => true, () => false);
        // Wait until the count queues behind this transaction.
        await vi.waitFor(async () => {
          await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
          const blocked = await tx.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS (SELECT FROM pg_stat_activity WHERE ${locker!.pid}::int = ANY(pg_blocking_pids(pid))) AS waiting
          `;
          expect(blocked[0]?.waiting).toBe(true);
        }, { timeout: 6000, interval: 25 });
        await tx.shareLink.update({ where: { id: share.id }, data: { [field]: new Date(0) } });
      }, { timeout: 10000 });
      expect(await claim).toBe(false);
      expect((await prisma.shareLink.findUniqueOrThrow({ where: { id: share.id } })).accessCount).toBe(0);
    } finally {
      await claim;
      await prisma.shareLink.delete({ where: { id: share.id } });
    }
  });

  it.each(["create", "count"] as const)("binds a queued share %s to the locked path", async operation => {
    const file = await prisma.fileEntry.create({ data: { name: "selected", relativePath: "selected", entryType: "FILE", storageNodeId: prefix } });
    const token = randomUUID();
    const share = await prisma.shareLink.create({ data: { storageNodeId: prefix, path: "selected", tokenHash: hashShareToken(token), createdBy: prefix, teamId: prefix } });
    let queued: Promise<string> | undefined;
    try {
      await prisma.$transaction(async tx => {
        const [locker] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid FROM file_entries WHERE id = ${file.id} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM share_links WHERE id = ${share.id} FOR UPDATE`;
        queued = operation === "create"
          ? createShareLinkFromFileEntry({ session: { ...session, permissions: ["storage:read", "share:create"], username: prefix, mustChangePassword: false }, fileEntryId: file.id })
              .then(row => row.share.path, error => error.status === 404 ? "stale" : Promise.reject(error))
          : recordShareDownload({ id: share.id, storageNodeId: prefix, path: "selected" }, randomUUID())
              .then(() => "counted", error => error.status === 404 ? "stale" : Promise.reject(error));
        await vi.waitFor(async () => {
          await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
          const [blocked] = await tx.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS (SELECT FROM pg_stat_activity
            WHERE ${locker!.pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
          expect(blocked?.waiting).toBe(true);
        }, { timeout: 6000, interval: 25 });
        await tx.fileEntry.update({ where: { id: file.id }, data: { relativePath: "moved" } });
        await tx.shareLink.update({ where: { id: share.id }, data: { path: "moved" } });
      }, { timeout: 10000 });
      expect(await queued).toBe("stale");
      expect(await prisma.shareLink.count({ where: { storageNodeId: prefix, path: "selected" } })).toBe(0);
    } finally {
      await Promise.allSettled([queued]);
      await prisma.shareLink.deleteMany({ where: { storageNodeId: prefix, path: { in: ["selected", "moved"] } } });
      await prisma.fileEntry.delete({ where: { id: file.id } });
    }
  });

  it("admits one of two simultaneous last downloads and returns only revocation metadata", async () => {
    const token = randomUUID();
    const share = await prisma.shareLink.create({ data: {
      storageNodeId: prefix, path: "one.txt", createdBy: prefix, teamId: prefix, maxDownloads: 1, tokenHash: hashShareToken(token),
    } });
    try {
      const count = () => recordShareDownload({ id: share.id, storageNodeId: prefix, path: "one.txt" }, randomUUID());
      const downloads = await Promise.allSettled([count(), count()]);
      expect(downloads.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(await prisma.shareLink.findUnique({ where: { id: share.id }, select: { accessCount: true } })).toEqual({ accessCount: 1 });
      const revoked = await revokeShareLink(share.id, prefix, session);
      expect(revoked).toEqual({ id: share.id, revokedAt: expect.any(Date) });
    } finally {
      await prisma.shareLink.delete({ where: { id: share.id } });
    }
  });

  it("applies only the owner's live path grants and stops serving a share when the owner is deleted", async () => {
    const token = randomUUID();
    const owner = randomUUID();
    await prisma.user.create({ data: { id: owner, username: owner, passwordHash: "unused", mustChangePassword: false,
      teamMembership: { create: { teamId: prefix, identityTemplateId: prefix } } } });
    const share = await prisma.shareLink.create({ data: { storageNodeId: prefix, path: "docs/file", createdBy: owner, teamId: prefix, tokenHash: hashShareToken(token) } });
    const otherGrant = await prisma.userStorageAccess.create({ data: { userId: prefix, storageNodeId: prefix, pathPrefix: "other" } });
    const resolve = () => resolveShareToken(token, undefined, undefined, { authorizedShareId: share.id });
    try {
      await expect(resolve()).resolves.toMatchObject({ id: share.id });
      const grant = await prisma.userStorageAccess.create({ data: { userId: owner, storageNodeId: prefix, pathPrefix: "other" } });
      await expect(resolve()).rejects.toMatchObject({ status: 404 });
      await prisma.userStorageAccess.delete({ where: { id: grant.id } });
      await prisma.user.delete({ where: { id: owner } });
      expect((await prisma.shareLink.findUniqueOrThrow({ where: { id: share.id } })).createdBy).toBeNull();
      await expect(resolve()).rejects.toMatchObject({ status: 404 });
    } finally {
      await prisma.userStorageAccess.delete({ where: { id: otherGrant.id } });
      await prisma.shareLink.delete({ where: { id: share.id } });
      await prisma.user.deleteMany({ where: { id: owner } });
    }
  });

  it("leaves an archived customer's share as it is, also when an administrator revokes it alone", async () => {
    const archived = `${prefix}-archived`;
    await prisma.team.create({ data: { id: archived, slug: archived, name: archived, deletedAt: new Date() } });
    await prisma.storageNode.create({ data: { id: archived, name: archived, driver: "LOCAL", basePath: "/nonexistent-share-fixture", teamId: archived } });
    const share = await prisma.shareLink.create({ data: { storageNodeId: archived, path: "kept.txt", createdBy: prefix, teamId: archived, tokenHash: `${archived}-token` } });
    const allCustomers = { userId: prefix, roles: ["admin" as const], currentTeamId: null };
    await expect(revokeShareLink(share.id, prefix, allCustomers)).rejects.toMatchObject({ status: 404 });
    expect(await prisma.shareLink.findUniqueOrThrow({ where: { id: share.id } })).toMatchObject({ revokedAt: null });
  });
});
