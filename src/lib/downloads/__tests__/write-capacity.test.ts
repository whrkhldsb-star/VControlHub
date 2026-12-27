import type { Prisma } from "@prisma/client";
import { expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { downloadWriteCapacity } from "../write-capacity";

const member: SessionPayload = {
  userId: "member", username: "member", mustChangePassword: false, roles: ["storage_manager"],
  currentTeamId: "team", permissions: ["storage:write"],
};

it("charges a POSIX path and its quota prefix using the destination's naming rules", async () => {
  const db = {
    storageNode: { findUnique: vi.fn(async () => ({ driver: "SFTP", basePath: "/drive", server: { operatingSystem: "LINUX" } })) },
    userStorageAccess: { findMany: vi.fn(async () => [
      { pathPrefix: "shared/2026:Q1", canWrite: true, quotaBytes: BigInt(100), maxFileBytes: null },
    ]) },
    fileEntry: {
      findFirst: vi.fn(async () => null),
      aggregate: vi.fn(async () => ({ _sum: { size: BigInt(65) } })),
    },
  };
  const input = { session: member, storageNodeId: "node", relativePath: "shared/2026:Q1" };
  await expect(downloadWriteCapacity(input, "sales|full.zip", db as unknown as Prisma.TransactionClient))
    .resolves.toEqual({ remainingBytes: BigInt(35), maxFileBytes: null });
  expect(db.fileEntry.aggregate).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ OR: [
      { relativePath: "shared/2026:Q1" }, { relativePath: { startsWith: "shared/2026:Q1/" } },
    ] }),
  }));
});

it.each([
  { operatingSystem: "LINUX", basePath: "/drive", allowed: true },
  { operatingSystem: "WINDOWS", basePath: "/drive", allowed: false },
  { operatingSystem: "LINUX", basePath: "C:/drive", allowed: false },
])("checks unmetered names on $operatingSystem at $basePath", async ({ operatingSystem, basePath, allowed }) => {
  const db = {
    storageNode: { findUnique: vi.fn(async () => ({ driver: "SFTP", basePath, server: { operatingSystem } })) },
    userStorageAccess: { findMany: vi.fn(async () => []) },
  };
  const manager: SessionPayload = { ...member, permissions: ["storage:write", "storage:manage-node"] };
  for (const session of [member, manager]) {
    const input = { session, storageNodeId: "node", relativePath: "shared" };
    const result = await downloadWriteCapacity(input, "CON.txt", db as unknown as Prisma.TransactionClient);
    expect(result).toEqual(allowed
      ? { remainingBytes: null, maxFileBytes: null }
      : { denied: true, remainingBytes: BigInt(0), maxFileBytes: BigInt(0) });
  }
});

it.each([false, true])("checks each enclosing quota and single-file limit independently of grant order (reversed=%s)", async reversed => {
  const grant = (pathPrefix: string, quota: number | null, maxFile: number | null) => ({
    pathPrefix, canWrite: true, quotaBytes: quota === null ? null : BigInt(quota), maxFileBytes: maxFile === null ? null : BigInt(maxFile),
  });
  const grants = [grant("", null, null), grant("parent", 100, 80), grant("parent/child", 60, 40), grant("sibling", 1, 1)];
  grants[2]!.canWrite = false; // The ancestor grants write; this child's limits still apply.
  const db = {
    storageNode: { findUnique: vi.fn(async () => ({ driver: "SFTP", basePath: "/data", server: { operatingSystem: "LINUX" } })) },
    userStorageAccess: { findMany: vi.fn(async () => reversed ? grants.reverse() : grants) },
    fileEntry: {
      findFirst: vi.fn(async () => ({ size: BigInt(5) })),
      aggregate: vi.fn(async ({ where }) => ({ _sum: { size: BigInt(where.OR[0].relativePath === "parent" ? 90 : 35) } })),
    },
  };
  const input = { session: member, storageNodeId: "node", relativePath: "parent/child" };
  await expect(downloadWriteCapacity(input, "file", db as unknown as Prisma.TransactionClient)).resolves.toEqual({
    remainingBytes: BigInt(15), maxFileBytes: BigInt(40), replacing: true,
  });
  expect(db.fileEntry.aggregate).toHaveBeenCalledTimes(2);
});

it("matches grants, replaced files, and quota sums case-insensitively on Windows SFTP nodes", async () => {
  const db = {
    storageNode: { findUnique: vi.fn(async () => ({ driver: "SFTP", basePath: "C:/data", server: { operatingSystem: "WINDOWS" } })) },
    userStorageAccess: { findMany: vi.fn(async () => [{ pathPrefix: "Docs", canWrite: true, quotaBytes: BigInt(100), maxFileBytes: BigInt(50) }]) },
    fileEntry: {
      findFirst: vi.fn(async () => ({ size: BigInt(10) })),
      aggregate: vi.fn(async () => ({ _sum: { size: BigInt(90) } })),
    },
  };
  const input = {
    session: member,
    storageNodeId: "node_win",
    relativePath: "docs/sub",
  };
  await expect(downloadWriteCapacity(input, "Report.txt", db as unknown as Prisma.TransactionClient)).resolves.toEqual({
    remainingBytes: BigInt(20),
    maxFileBytes: BigInt(50),
    replacing: true,
  });
  expect(db.fileEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({
      relativePath: { in: ["docs/sub/Report.txt"], mode: "insensitive" },
    }),
  }));
  expect(db.fileEntry.aggregate).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({
      OR: [
        { relativePath: { in: ["Docs"], mode: "insensitive" } },
        { relativePath: { startsWith: "Docs/", mode: "insensitive" } },
      ],
    }),
  }));
});
