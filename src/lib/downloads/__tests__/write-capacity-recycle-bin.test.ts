import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";

const mocks = vi.hoisted(() => ({
  prisma: {
    userStorageAccess: { findMany: vi.fn() },
    storageNode: { findUnique: vi.fn(), findFirst: vi.fn() },
    fileEntry: { findFirst: vi.fn(), findMany: vi.fn(), aggregate: vi.fn() },
    mediaUploadSession: { findFirst: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));

import { downloadWriteCapacity } from "@/lib/downloads/write-capacity";

const operatorSession: SessionPayload = {
  userId: "u-op",
  username: "op",
  roles: ["operator"],
  mustChangePassword: false,
  currentTeamId: "team-1",
  permissions: ["storage:read", "storage:write", "storage:delete"],
};

describe("Wave A W1 — Shard 4 fixes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("F-3: downloadWriteCapacity counts recycle-bin bytes (does not filter isDeleted: false on aggregate)", async () => {
    mocks.prisma.userStorageAccess.findMany.mockResolvedValue([
      { canWrite: true, pathPrefix: "inbox", maxFileBytes: null, quotaBytes: BigInt(1000) },
    ]);
    mocks.prisma.storageNode.findUnique.mockResolvedValue({
      driver: "LOCAL",
      basePath: "/data",
      server: null,
    });
    mocks.prisma.fileEntry.findFirst.mockResolvedValue(null);
    mocks.prisma.fileEntry.aggregate.mockResolvedValue({ _sum: { size: BigInt(800) } });

    const cap = await downloadWriteCapacity(
      { session: operatorSession, storageNodeId: "node-1", relativePath: "inbox" },
      "new.bin",
      mocks.prisma as never,
    );
    expect(cap.remainingBytes).toBe(BigInt(200));
    const aggWhere = mocks.prisma.fileEntry.aggregate.mock.calls[0]![0].where;
    expect(aggWhere).not.toHaveProperty("isDeleted");
  });
});
