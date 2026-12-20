// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { checkStorageNodeHealth } from "@/lib/storage";
import { tenantStorageBasePath } from "@/lib/storage/path-utils";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getFilesListing } from "../listing-service";
import { listFilesQuerySchema } from "../schema";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("first visit to a local customer drive", () => {
  const id = randomUUID();
  const session: SessionPayload = { userId: id, username: id, roles: ["admin"], currentTeamId: id, mustChangePassword: false };
  let root: string;
  const visit = () => getFilesListing(session, listFilesQuerySchema.parse({ nodeId: id }));

  beforeAll(async () => {
    assertDisposableTestDatabase();
    root = await mkdtemp(path.join(tmpdir(), "customer-drive-"));
    vi.stubEnv("STORAGE_ROOT", root);
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.storageNode.create({ data: {
      id, name: id, driver: "LOCAL", isDefault: true, teamId: id, basePath: tenantStorageBasePath(id),
      healthStatus: "UNHEALTHY", lastHealthError: "ENOENT",
    } });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (root) {
      await prisma.storageNode.deleteMany({ where: { teamId: id } });
      await prisma.user.deleteMany({ where: { id } });
      await prisma.team.deleteMany({ where: { id } });
      await rm(root, { recursive: true, force: true });
    }
    await closeAdvisoryLockPoolForTests();
    await prisma.$disconnect();
  });

  it("prepares the empty default root before scanning and clears a stale missing-directory warning", async () => {
    const { listing, nodes } = await visit();
    expect(listing.syncWarning).toBeNull();
    expect(listing.stats.totalEntries).toBe(0);
    expect(listing.nodes[0]?.healthStatus).toBe("HEALTHY");
    expect(nodes[0]?.lastHealthError).toBeNull();
    await writeFile(path.join(tenantStorageBasePath(id), "notes.txt"), "first file");
    const next = await visit();
    expect(next.listing.files.map(row => row.name)).toEqual(["notes.txt"]);
    expect(next.listing.stats.totalEntries).toBe(1);
    const entry = { storageNodeId: id, relativePath: "notes.txt" };
    await prisma.fileEntry.updateMany({ where: entry, data: { isDeleted: true } });
    expect((await visit()).listing.stats.totalEntries).toBe(0);
    await prisma.fileEntry.updateMany({ where: entry, data: { isDeleted: false } });
    expect((await visit()).listing.stats.totalEntries).toBe(1);
    expect(next.nodes[0]?.healthStatus).toBe("HEALTHY");
  });

  it("keeps a missing user-configured directory unhealthy even when it is the default", async () => {
    const basePath = path.join(root, "unmounted");
    await prisma.storageNode.update({ where: { id }, data: { basePath, lastHealthyAt: null } });
    try {
      expect((await checkStorageNodeHealth(id, session)).healthStatus).toBe("UNHEALTHY");
      await expect(stat(basePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await prisma.storageNode.update({ where: { id }, data: { basePath: tenantStorageBasePath(id) } });
    }
  });
});
