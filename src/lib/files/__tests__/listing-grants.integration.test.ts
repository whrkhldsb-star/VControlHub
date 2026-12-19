// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { getFilesListing } from "../listing-service";
import { listFilesQuerySchema } from "../schema";
import type { SessionPayload } from "@/lib/auth/session";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("file listing grant boundary", () => {
  const id = `listing-grant-${randomUUID()}`;
  const session: SessionPayload = { userId: id, username: id, roles: [], permissions: ["storage:read"], currentTeamId: id, mustChangePassword: false };
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "test-no-login" } });
    await prisma.storageNode.create({ data: { id, name: id, driver: "LOCAL", basePath: "/nonexistent-audit-root", teamId: id } });
    await prisma.userStorageAccess.create({ data: { userId: id, storageNodeId: id, pathPrefix: "public/nested", canRead: true } });
    await prisma.fileEntry.createMany({ data: [
      { storageNodeId: id, relativePath: "public/nested/visible.txt", name: "visible.txt", entryType: "FILE", size: BigInt(1) },
      { storageNodeId: id, relativePath: "public/secret.txt", name: "secret.txt", entryType: "FILE", size: BigInt(2) },
      { storageNodeId: id, relativePath: "secret/private.txt", name: "private.txt", entryType: "FILE", size: BigInt(3) },
    ] });
  });
  afterAll(async () => { await prisma.storageNode.deleteMany({ where: { id } }); await prisma.user.deleteMany({ where: { id } }); await prisma.team.deleteMany({ where: { id } }); await prisma.$disconnect(); });
  it("filters recursive results, totals and node counts before pagination", async () => {
    const { listing } = await getFilesListing(session, listFilesQuerySchema.parse({ nodeId: id, q: ".txt", scope: "all", sync: "0", pageSize: 1 }));
    expect(listing.files.map((row) => row.name)).toEqual(["visible.txt"]);
    expect(listing.pagination.totalItems).toBe(1);
    expect(listing.stats.totalEntries).toBe(1);
    expect(listing.nodes[0]?.fileCount).toBe(1);
  });
  it("keeps uploads off in a read-only directory despite role-level write access", async () => {
    const writer: SessionPayload = { ...session, permissions: ["storage:read", "storage:write"] };
    const { listing } = await getFilesListing(writer, listFilesQuerySchema.parse({ nodeId: id, path: "public/nested", sync: "0" }));
    expect(listing.permissions.canEditLocalFiles).toBe(true);
    expect(listing.nodes[0]?.canWrite).toBe(false);
  });
  it("permits traversal to a readable descendant without exposing sibling metadata", async () => {
    const { listing } = await getFilesListing(session, listFilesQuerySchema.parse({ nodeId: id, path: "public", sync: "1" }));
    expect(listing.files).toEqual([]);
    expect(listing.folders.map((row) => row.relativePath)).toEqual(["public/nested"]);
    expect(listing.folders[0]?.fileCount).toBe(1);
    expect(listing.syncWarning).toBeNull();
  });
  it("refuses a forbidden directory before filesystem synchronization", async () => {
    await expect(getFilesListing(session, listFilesQuerySchema.parse({ nodeId: id, path: "secret", sync: "1" }))).rejects.toThrow();
  });
});
