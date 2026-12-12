// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/storage/nodes/[id]/pair/route";
import type { SessionPayload } from "@/lib/auth/session";
import { requireApiPermission } from "@/lib/auth/require-api-permission";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { deleteServerProfile } from "@/lib/server/service-profile-deletion";
import { countLostFileWrites, fileWriteFence, parseFileCredential, resolveLostFileWrites } from "../agent-file-queue";

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: vi.fn() }));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("file Agent write recovery", () => {
  const id = randomUUID().replaceAll("-", "");
  const session: SessionPayload = {
    userId: id, username: id, roles: [], permissions: ["storage:manage-node"], currentTeamId: id, mustChangePassword: false,
  };
  const pair = (body?: unknown) => POST(new Request(`https://hub.test/api/storage/nodes/${id}/pair`, {
    method: "POST", body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) });
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/test|_ci/.test(url.pathname)) {
      throw new Error("requires an isolated loopback test database");
    }
    vi.mocked(requireApiPermission).mockResolvedValue({ session });
    await prisma.team.create({ data: { id, name: id, slug: id } });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.server.create({ data: {
      id, teamId: id, name: id, host: "recovery.invalid", username: "test", managementMode: "AGENT", agentTokenHash: id,
    } });
    await prisma.storageNode.create({ data: {
      id, teamId: id, name: id, driver: "AGENT", basePath: "/",
      agentFileShare: { create: { id, serverId: id, teamId: id, tokenHash: id, agentHash: id } },
    } });
  });
  afterAll(async () => {
    await prisma.setting.deleteMany({ where: { key: { startsWith: fileWriteFence(id) } } });
    await prisma.storageNode.deleteMany({ where: { id } });
    await prisma.server.deleteMany({ where: { id: { in: [id, id + "-delete"] } } });
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id } });
    await closeAdvisoryLockPoolForTests();
    await prisma.$disconnect();
  });

  it("counts distinct writes, requires explicit confirmation and rotates with a critical audit", async () => {
    const call = { shareId: id, tokenHash: id, claimed: true, expiresAt: new Date() };
    await prisma.agentFileCall.createMany({ data: [
      { ...call, id, payload: { op: "publish" } }, { ...call, payload: { op: "rename" } },
      { ...call, payload: { op: "stat" } }, { ...call, payload: { op: "copy" }, result: { offset: 2 } },
    ] });
    await prisma.setting.createMany({ data: [id, "orphan"].map(job => ({ key: fileWriteFence(id, job), value: id })) });
    const blocked = await pair();
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ code: "FILE_AGENT_LOST_WRITES", details: { count: 3 }, message: expect.stringContaining("3") });
    expect((await pair({ fileAgentStopped: "true" })).status).toBe(400);
    expect((await pair({ fileAgentStopped: false })).status).toBe(409);
    expect(await countLostFileWrites(prisma, id)).toBe(3);
    expect(await prisma.agentFileShare.findUnique({ where: { id } })).toMatchObject({ tokenHash: id });
    const paired = await pair({ fileAgentStopped: true });
    expect(paired.status).toBe(200);
    const { token } = await paired.json();
    expect(await prisma.agentFileShare.findUnique({ where: { id } })).toMatchObject({ tokenHash: parseFileCredential("Bearer " + token) });
    expect(await countLostFileWrites(prisma, id)).toBe(0);
    expect(await prisma.auditLog.findFirst({ where: { actorId: id, action: "storage.file_agent_fences_resolved" } })).toMatchObject({
      severity: "CRITICAL", teamId: id, detail: { serverId: id, actorUserId: id, clearedCalls: 2, clearedFences: 2 },
    });
  });

  it("checks permission, current customer and confirmation on standalone recovery", async () => {
    await expect(resolveLostFileWrites(id, { ...session, permissions: [] }, { fileAgentStopped: true })).rejects.toMatchObject({ status: 403 });
    await expect(resolveLostFileWrites(id, { ...session, currentTeamId: "other" }, { fileAgentStopped: true })).rejects.toThrow();
    await expect(resolveLostFileWrites(id, session, { fileAgentStopped: false as never })).rejects.toMatchObject({ status: 400 });
  });

  it("clears only unresolved write calls during standalone recovery", async () => {
    const call = { shareId: id, tokenHash: id, claimed: true, expiresAt: new Date() };
    await prisma.agentFileCall.createMany({ data: [
      { ...call, payload: { op: "publish" } }, { ...call, payload: {} },
      { ...call, payload: { op: "stat" } }, { ...call, payload: { op: "copy" }, result: { offset: 2 } },
      { ...call, payload: { op: "rename" }, claimed: false },
    ] });
    expect(await countLostFileWrites(prisma, id)).toBe(2);
    await expect(resolveLostFileWrites(id, session, { fileAgentStopped: true })).resolves.toMatchObject({ clearedCalls: 2 });
    expect(await countLostFileWrites(prisma, id)).toBe(0);
    expect(await prisma.agentFileCall.count({ where: { shareId: id } })).toBe(3);
  });

  it("rolls recovery back if the actor disappears before the audit is recorded", async () => {
    const key = fileWriteFence(id, "rollback");
    await prisma.setting.create({ data: { key, value: id } });
    await expect(resolveLostFileWrites(id, { ...session, userId: randomUUID() }, { fileAgentStopped: true }))
      .rejects.toMatchObject({ code: "P2003" });
    expect(await prisma.setting.findUnique({ where: { key } })).toMatchObject({ value: id });
    await prisma.setting.delete({ where: { key } });
  });

  it("removes only the deleted server's durable fences", async () => {
    const serverId = id + "-delete";
    await prisma.server.create({ data: { id: serverId, teamId: id, name: id, host: "deleted.invalid", username: "test" } });
    const key = fileWriteFence(serverId, "old");
    const other = fileWriteFence(id, "other");
    const pending = "agent.install." + serverId;
    await prisma.setting.createMany({ data: [key, other, pending].map(key => ({ key, value: id })) });
    await deleteServerProfile(serverId, { ...session, roles: ["admin"] });
    expect(await prisma.setting.findUnique({ where: { key } })).toBeNull();
    expect(await prisma.setting.findUnique({ where: { key: pending } })).toBeNull();
    expect(await prisma.setting.findUnique({ where: { key: other } })).toMatchObject({ value: id });
  });
});
