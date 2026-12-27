// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { prepareResourceNarrowing } from "@/lib/user/permission-grants";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { assertStorageAccess, getStorageAccessCapabilities, getStorageAccessCapabilityKey, getStorageWriteCapacity } from "../access-control";
import { sessionHasQuotaGrantsOnNode } from "../access-grants";
import { getReadableStorageScope, readableStoragePath } from "../readable-scope";

// Save the same policy immediately after PostgreSQL returns the first set of rows.
// The editor replaces their ids, so the previous page's cursor no longer exists.
const afterRead = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", async load => {
  const db = await load<typeof import("@/lib/db")>();
  if (process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1") return db;
  return { ...db, prisma: db.prisma.$extends({ query: { userStorageAccess: {
    async findMany({ args, query }) {
      const rows = await query(args);
      await afterRead(rows.length);
      return rows;
    },
  } } }) };
});

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("storage grant replacement", () => {
  const id = randomUUID();
  const session: SessionPayload = {
    userId: id, username: id, currentTeamId: id, roles: [], mustChangePassword: false,
    permissions: ["storage:read", "storage:write", "storage:delete"],
  };
  const blocked = { storageNodeId: id + "-blocked", relativePath: "folder/file" };
  const target = { storageNodeId: id, relativePath: "folder/file" };
  const grants = [
    ...Array.from({ length: 500 }, (_, index) => ({
      storageNodeId: id, pathPrefix: index ? "area-" + index : "", canRead: true, canWrite: true,
    })),
    { storageNodeId: id, pathPrefix: "folder", canRead: false, canWrite: true, quotaBytes: 21, maxFileBytes: 8 },
  ];

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, slug: id, name: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.storageNode.createMany({ data: [id, blocked.storageNodeId, id + "-free", id + "-large"].map(node => ({
      id: node, name: node, driver: "WEBDAV" as const, basePath: "/data", teamId: id,
    })) });
    await prisma.userStorageAccess.create({ data: { id: "z-blocked", userId: id, storageNodeId: blocked.storageNodeId, canRead: false } });
    await prisma.userStorageAccess.createMany({ data: Array.from({ length: 5001 }, (_, index) => ({
      id: "large-" + String(index).padStart(4, "0"), userId: id, storageNodeId: id + "-large", pathPrefix: "path-" + index,
    })) });
  });

  async function replaceDuringRead() {
    await prisma.userStorageAccess.deleteMany({ where: { userId: id, storageNodeId: id } });
    await prisma.userStorageAccess.createMany({ data: grants.map((grant, index) => ({
      ...grant, userId: id, id: "g-" + String(index).padStart(4, "0"),
    })) });
    afterRead.mockReset().mockImplementationOnce(async () => {
      await prisma.$transaction(async tx => {
        const save = await prepareResourceNarrowing(tx, { userId: id, teamId: id, storageAccessScopeIds: [id], storageAccess: grants });
        await save();
      });
    });
  }

  it("keeps a different node blocked in both capability checks and listings", async () => {
    const free = { ...blocked, storageNodeId: id + "-free" };
    await replaceDuringRead();
    const caps = await getStorageAccessCapabilities({ session, targets: [target, blocked, free] });
    expect(caps.get(getStorageAccessCapabilityKey(blocked)!)).toEqual({ canRead: false, canWrite: false, canDelete: false });
    expect(caps.get(getStorageAccessCapabilityKey(free)!)).toEqual({ canRead: true, canWrite: true, canDelete: true });
    expect(afterRead).toHaveBeenCalledExactlyOnceWith(502);

    await replaceDuringRead();
    const scope = await getReadableStorageScope(session);
    expect(readableStoragePath(scope, blocked.storageNodeId, blocked.relativePath)).toBe(false);
    expect(readableStoragePath(scope, free.storageNodeId, free.relativePath)).toBe(true);
    expect(readableStoragePath(scope, id + "-large", "path-5000/file")).toBe(true);
    expect(readableStoragePath(scope, id + "-large", "private")).toBe(false);
    expect(afterRead).toHaveBeenCalledExactlyOnceWith(5503);
  });

  it("retains a later file size and quota limit for checks, admission and locking", async () => {
    await replaceDuringRead();
    await expect(assertStorageAccess({ session, ...target, operation: "write", writeBytes: 9 }))
      .resolves.toMatchObject({ allowed: false, reason: "file_too_large" });
    expect(afterRead).toHaveBeenCalledExactlyOnceWith(501);
    await replaceDuringRead();
    await expect(getStorageWriteCapacity({ session, ...target })).resolves.toEqual({ maxFileBytes: BigInt(8), remainingBytes: BigInt(21) });
    expect(afterRead).toHaveBeenCalledExactlyOnceWith(501);
    await replaceDuringRead();
    await expect(sessionHasQuotaGrantsOnNode(session, id)).resolves.toBe(true);
    expect(afterRead).toHaveBeenCalledExactlyOnceWith(501);
  });
});
