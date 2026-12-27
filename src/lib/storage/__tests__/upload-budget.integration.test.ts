// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { beginUploadFinalization } from "../upload-lease";
import { cancelMediaUploadSession, completeMediaUploadSession, initMediaUploadSession } from "../upload-session";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("active upload budget per customer", () => {
  let dir: string;
  const quota = "STORAGE_MAX_ACTIVE_UPLOAD_BYTES_PER_TEAM";
  const denied = { reason: "upload_budget_exceeded" };
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.user.createMany({ data: ["alice", "bob"].map(id => ({ id, username: id, passwordHash: "unused" })) });
    await prisma.team.create({ data: { id: "target", name: "target", slug: "target" } });
  });
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "vch-upload-budget-"));
    vi.stubEnv("MEDIA_UPLOAD_TMP_DIR", dir);
    vi.stubEnv(quota, "10");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  function init(currentTeamId: string | null, totalSize: number, userId = "alice", storageNodeId?: string) {
    const session: SessionPayload = {
      userId, username: userId, currentTeamId, mustChangePassword: false, roles: currentTeamId ? [] : ["admin"],
      permissions: ["storage:write", "image:write"],
    };
    return initMediaUploadSession({
      session, userId, totalSize, storageNodeId, imageDestination: true, filename: "image.png", mimeType: "image/png",
    });
  }

  it("admits exactly the shared limit across concurrent users and releases cancelled reservations", async () => {
    const results = await Promise.allSettled(["alice", "bob"].map(user => init("shared", 6, user)));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")?.reason).toMatchObject(denied);
    const row = await prisma.mediaUploadSession.findFirstOrThrow({ where: { teamId: "shared" } });
    await expect(init("shared", 4)).resolves.toMatchObject({ status: "PENDING" });
    await expect(init("shared", 1)).rejects.toMatchObject(denied);
    await expect(init("separate", 10)).resolves.toMatchObject({ status: "PENDING" });
    await cancelMediaUploadSession(row.id, row.userId, "shared");
    await expect(init("shared", 6)).resolves.toMatchObject({ status: "PENDING" });
  });

  it("charges the selected node's customer even when an administrator has no current selection", async () => {
    await prisma.storageNode.createMany({ data: ["one", "two"].map(id => ({
      id, name: id, teamId: "target", driver: "LOCAL" as const, basePath: join(dir, id),
    })) });
    await init(null, 6, "alice", "one");
    await expect(init(null, 5, "bob", "two")).rejects.toMatchObject(denied);
    await expect(init("target", 5)).rejects.toMatchObject(denied);
  });

  it("releases expired uploads while a finalizer keeps its slot beyond expiry until completion", async () => {
    const expired = await init("lease", 10);
    await prisma.mediaUploadSession.update({ where: { id: expired.id }, data: { status: "UPLOADING", expiresAt: new Date(0) } });
    const current = await init("lease", 10);
    const lease = await beginUploadFinalization(current.id, "alice", "lease");
    try {
      await prisma.mediaUploadSession.update({ where: { id: current.id }, data: { expiresAt: new Date(0) } });
      await expect(init("lease", 1)).rejects.toMatchObject(denied);
      await completeMediaUploadSession({
        sessionId: current.id, userId: "alice", checksum: "a".repeat(64), allowedStatuses: ["FINALIZING"], finalizationToken: lease.token,
      });
      await expect(init("lease", 10)).resolves.toMatchObject({ status: "PENDING" });
    } finally {
      lease.stop();
    }
  });

  it("honors existing active uploads after a limit is enabled", async () => {
    vi.stubEnv(quota, "0");
    await init("existing", 20);
    vi.stubEnv(quota, "10");
    await expect(init("existing", 1)).rejects.toMatchObject(denied);
  });
});
