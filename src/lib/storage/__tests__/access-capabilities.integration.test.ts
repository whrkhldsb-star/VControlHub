// @vitest-environment node
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { assertStorageAccess, getStorageAccessCapabilities, getStorageAccessCapabilityKey } from "../access-control";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("batched storage access (PostgreSQL)", () => {
  const id = randomUUID();
  const member: SessionPayload = {
    userId: id, username: id, roles: [], currentTeamId: id, mustChangePassword: false,
    permissions: ["storage:read", "storage:write", "storage:delete"],
  };
  const other = id + "-other";
  const archived = id + "-archived";
  const unrestricted = id + "-unrestricted";
  const unassigned = id + "-unassigned";
  const colon = id + ":part";
  const escaped = id + "%3Apart";
  const denied = { canRead: false, canWrite: false, canDelete: false };
  const allowed = { canRead: true, canWrite: true, canDelete: true };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: [id, other, archived].map(team => ({
      id: team, name: team, slug: team, deletedAt: team === archived ? new Date() : null,
    })) });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.storageNode.createMany({ data: [id, unrestricted, colon, escaped, other, archived, unassigned].map(node => ({
      id: node, name: node, driver: "WEBDAV" as const, basePath: "/files",
      teamId: node === unassigned ? null : node === other || node === archived ? node : id,
    })) });
    await prisma.userStorageAccess.createMany({ data: [id, escaped].map(storageNodeId => ({
      userId: id, storageNodeId, pathPrefix: "public", ...allowed,
    })) });
  });

  it("inherits permissions only on visible nodes, including when the grant query returns nothing", async () => {
    const targets = [unrestricted, other, unassigned, archived, "missing"].map(storageNodeId => ({
      storageNodeId, relativePath: "report",
    }));
    const capabilities = await getStorageAccessCapabilities({ session: member, targets });
    for (const target of targets) {
      const key = getStorageAccessCapabilityKey(target)!;
      expect(capabilities.get(key)).toEqual(target.storageNodeId === unrestricted ? allowed : denied);
    }
  });

  it("keeps invisible nodes denied beside a granted path, including for a manager in one customer", async () => {
    const targets = [id, other, archived].map(storageNodeId => ({ storageNodeId, relativePath: "public/report" }));
    for (const session of [member, { ...member, roles: ["admin"] } satisfies SessionPayload]) {
      const capabilities = await getStorageAccessCapabilities({ session, targets });
      for (const target of targets) {
        expect(capabilities.get(getStorageAccessCapabilityKey(target)!)).toEqual(target.storageNodeId === id ? allowed : denied);
      }
    }
  });

  it("keeps a colon in a path distinct from a colon or escaped text in a node id", async () => {
    const targets = [
      { storageNodeId: id, relativePath: "part:document" },
      { storageNodeId: colon, relativePath: "document" },
      { storageNodeId: escaped, relativePath: "document" },
    ];
    const capabilities = await getStorageAccessCapabilities({ session: member, targets });
    expect(capabilities.size).toBe(3);
    for (const target of targets) {
      const read = await assertStorageAccess({ session: member, ...target, operation: "read" });
      expect(capabilities.get(getStorageAccessCapabilityKey(target)!)).toEqual(read.allowed ? allowed : denied);
    }
  });
});
