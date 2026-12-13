// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { deleteServerProfile } from "@/lib/server/service-profile-deletion";
import { countLostFileWrites, fileWriteFence, pollFileAgent, resolveOrphanedFileWrites, sweepExpiredFileAgentCalls } from "../agent-file-queue";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

/**
 * Write fences live in their own logged table. A fence outlives the share it was claimed through: when that share
 * is unmounted or replaced, no pairing reaches it any more, yet it still blocks deleting the server.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("file Agent write fences", () => {
  const id = randomUUID().replaceAll("-", "");
  const bare = id + "-bare";
  const share = { id: id + "-share", tokenHash: id + "-token" };
  const admin: SessionPayload = {
    userId: id, username: id, roles: ["admin"], permissions: ["server:write", "storage:manage-node"], currentTeamId: null, mustChangePassword: false,
  };
  const orphanedFences = (serverId: string) => [
    prisma.agentFileWriteFence.create({ data: { serverId, shareId: "unmounted-share", callId: "orphan", tokenHash: "old" } }),
    // A fence an older release kept in settings, owned by a share that no longer exists.
    prisma.setting.create({ data: { key: fileWriteFence(serverId, "legacy-orphan"), value: "share:replaced-share:old" } }),
  ];

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.server.create({ data: { id, teamId: id, name: id, host: "fences.invalid", username: "test", managementMode: "AGENT", agentTokenHash: id } });
    await prisma.server.create({ data: { id: bare, teamId: id, name: bare, host: "bare-fences.invalid", username: "test" } });
    await prisma.storageNode.create({ data: {
      id, teamId: id, name: id, driver: "AGENT", basePath: "/",
      agentFileShare: { create: { ...share, serverId: id, teamId: id, agentHash: id } },
    } });
  });
  afterAll(async () => {
    await prisma.setting.deleteMany({ where: { key: { startsWith: fileWriteFence(id) } } });
    await prisma.setting.deleteMany({ where: { key: { startsWith: fileWriteFence(bare) } } });
    await prisma.storageNode.deleteMany({ where: { id: { startsWith: id } } });
    await prisma.server.deleteMany({ where: { id: { in: [id, bare] } } });
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await closeAdvisoryLockPoolForTests();
    await prisma.$disconnect();
  });

  it("fences a claimed write in the typed table and the rollback row, and releases both on the final receipt", async () => {
    const call = await prisma.agentFileCall.create({ data: {
      shareId: share.id, tokenHash: share.tokenHash, payload: { op: "publish", path: "a" }, expiresAt: new Date(Date.now() + 60_000),
    } });
    const reply = await pollFileAgent(share.tokenHash, "root", true, undefined, 2);
    expect(reply?.job).toMatchObject({ id: call.id });
    expect(await prisma.agentFileWriteFence.findUnique({ where: { serverId_callId: { serverId: id, callId: call.id } } }))
      .toMatchObject({ shareId: share.id, tokenHash: share.tokenHash });
    // A hub rolled back to the release before the typed table sees the same fence in settings.
    expect(await prisma.setting.findUnique({ where: { key: fileWriteFence(id, call.id) } }))
      .toMatchObject({ value: `share:${share.id}:${share.tokenHash}` });
    // The claimed call and both copies of its fence are one unresolved write.
    expect(await countLostFileWrites(prisma, id)).toBe(1);

    await pollFileAgent(share.tokenHash, "root", true, { id: call.id, result: { offset: 1 } }, 2);
    expect(await prisma.agentFileWriteFence.count({ where: { serverId: id } })).toBe(0);
    expect(await prisma.setting.count({ where: { key: fileWriteFence(id, call.id) } })).toBe(0);
    expect(await countLostFileWrites(prisma, id)).toBe(0);
  });

  it("keeps a swept write's fence in both stores until the audited recovery clears that write", async () => {
    // A share unmounted after its write lost the receipt: the sweep fenced the write first.
    const gone = { id: id + "-gone", tokenHash: id + "-gone-token" };
    await prisma.storageNode.create({ data: {
      id: gone.id, teamId: id, name: gone.id, driver: "AGENT", basePath: "/",
      agentFileShare: { create: { ...gone, serverId: id, teamId: id, agentHash: id } },
    } });
    const call = await prisma.agentFileCall.create({ data: {
      shareId: gone.id, tokenHash: gone.tokenHash, claimed: true, payload: { op: "publish", path: "a" }, expiresAt: new Date("2024-01-01"),
    } });
    await sweepExpiredFileAgentCalls(new Date("2024-01-02"));
    expect(await prisma.agentFileWriteFence.findUnique({ where: { serverId_callId: { serverId: id, callId: call.id } } }))
      .toMatchObject({ shareId: gone.id, tokenHash: gone.tokenHash });
    expect(await prisma.setting.findUnique({ where: { key: fileWriteFence(id, call.id) } }))
      .toMatchObject({ value: `share:${gone.id}:${gone.tokenHash}` });
    await prisma.storageNode.delete({ where: { id: gone.id } });

    const { details } = await resolveOrphanedFileWrites(id, admin, {}).catch(error => error);
    expect(details.count).toBe(1);
    await expect(resolveOrphanedFileWrites(id, admin, { fileAgentStopped: true, confirmDigest: details.confirmDigest }))
      .resolves.toEqual({ serverId: id, orphaned: true, clearedCalls: 0, clearedFences: 1 });
    expect(await prisma.agentFileWriteFence.count({ where: { serverId: id } })).toBe(0);
    expect(await prisma.setting.count({ where: { key: fileWriteFence(id, call.id) } })).toBe(0);
    expect(await countLostFileWrites(prisma, id)).toBe(0);
  });

  it("clears exactly the confirmed fences when a sibling share is unmounted while the recovery runs", async () => {
    await Promise.all(orphanedFences(id));
    const sibling = { id: id + "-sibling", tokenHash: id + "-sibling-token" };
    await prisma.storageNode.create({ data: {
      id: sibling.id, teamId: id, name: sibling.id, driver: "AGENT", basePath: "/",
      agentFileShare: { create: { ...sibling, serverId: id, teamId: id, agentHash: id } },
    } });
    await prisma.agentFileWriteFence.create({ data: { serverId: id, shareId: sibling.id, callId: "sibling", tokenHash: sibling.tokenHash } });
    await prisma.setting.create({ data: { key: fileWriteFence(id, "sibling-legacy"), value: `share:${sibling.id}:${sibling.tokenHash}` } });
    const { details } = await resolveOrphanedFileWrites(id, admin, {}).catch(error => error);
    expect(details.count).toBe(2);

    // Unmounting locks the node, not the server. Hold both fence stores so the confirmation has reviewed and
    // waits at its first delete, then unmount the sibling share before it continues.
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const unmount = prisma.$transaction(async tx => {
      await tx.$executeRaw`LOCK TABLE agent_file_write_fences, settings IN SHARE MODE`;
      held.resolve();
      await release.promise;
      await tx.storageNode.delete({ where: { id: sibling.id } });
    }, { timeout: 20_000 });
    try {
      await held.promise;
      const confirmed = resolveOrphanedFileWrites(id, admin, { fileAgentStopped: true, confirmDigest: details.confirmDigest });
      await vi.waitFor(async () => {
        const [row] = await prisma.$queryRaw<Array<{ waiting: number }>>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        expect(row!.waiting).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 25 });
      release.resolve();
      await unmount;
      await expect(confirmed).resolves.toEqual({ serverId: id, orphaned: true, clearedCalls: 0, clearedFences: 2 });
      // The sibling's fences became orphaned after the review: they wait for a confirmation of their own.
      expect(await prisma.agentFileWriteFence.findMany({ where: { serverId: id }, select: { callId: true } })).toEqual([{ callId: "sibling" }]);
      expect(await prisma.setting.findUnique({ where: { key: fileWriteFence(id, "sibling-legacy") } })).toBeTruthy();
    } finally {
      release.resolve();
      await unmount.catch(() => undefined);
      await prisma.storageNode.deleteMany({ where: { id: sibling.id } });
      await prisma.agentFileWriteFence.deleteMany({ where: { serverId: id } });
      await prisma.setting.deleteMany({ where: { key: { startsWith: fileWriteFence(id) } } });
    }
  });

  it("clears only fences whose share is gone, after the operator confirms their digest", async () => {
    await Promise.all(orphanedFences(id));
    await prisma.agentFileWriteFence.create({ data: { serverId: id, shareId: share.id, callId: "live", tokenHash: share.tokenHash } });
    expect(await countLostFileWrites(prisma, id)).toBe(3);

    const preview = await resolveOrphanedFileWrites(id, admin, {}).catch(error => error);
    expect(preview).toMatchObject({ status: 409, code: "FILE_AGENT_LOST_WRITES", details: { count: 2, confirmDigest: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    const { confirmDigest } = preview.details;
    await expect(resolveOrphanedFileWrites(id, admin, { confirmDigest })).rejects.toMatchObject({ status: 409 });
    await expect(resolveOrphanedFileWrites(id, admin, { fileAgentStopped: true, confirmDigest: "0".repeat(64) })).rejects.toMatchObject({ status: 409 });
    await expect(resolveOrphanedFileWrites(id, { ...admin, roles: [], permissions: ["server:write"] }, { fileAgentStopped: true, confirmDigest }))
      .rejects.toMatchObject({ status: 403 });

    await expect(resolveOrphanedFileWrites(id, admin, { fileAgentStopped: true, confirmDigest }))
      .resolves.toEqual({ serverId: id, orphaned: true, clearedCalls: 0, clearedFences: 2 });
    // The live share's fence is still for its own pairing to resolve.
    expect(await countLostFileWrites(prisma, id)).toBe(1);
    expect(await prisma.agentFileWriteFence.findMany({ where: { serverId: id }, select: { callId: true } })).toEqual([{ callId: "live" }]);
    expect(await prisma.auditLog.findFirst({ where: { actorId: id, action: "storage.file_agent_fences_resolved" }, orderBy: { createdAt: "desc" } })).toMatchObject({
      severity: "CRITICAL", teamId: id, detail: { serverId: id, orphaned: true, clearedFences: 2, actorUserId: id },
    });
    await expect(resolveOrphanedFileWrites(id, admin, {})).resolves.toMatchObject({ clearedFences: 0 });
    await prisma.agentFileWriteFence.deleteMany({ where: { serverId: id } });
  });

  it("lets a server blocked only by orphaned fences be deleted without a transfer", async () => {
    await Promise.all(orphanedFences(bare));
    await expect(deleteServerProfile(bare, admin)).rejects.toMatchObject({ name: "BusinessError" });
    const { details } = await resolveOrphanedFileWrites(bare, admin, {}).catch(error => error);
    expect(details.count).toBe(2);
    await resolveOrphanedFileWrites(bare, admin, { fileAgentStopped: true, confirmDigest: details.confirmDigest });
    await expect(deleteServerProfile(bare, admin)).resolves.toMatchObject({ deleted: true });
    expect(await prisma.setting.count({ where: { key: { startsWith: fileWriteFence(bare) } } })).toBe(0);
  });
});
