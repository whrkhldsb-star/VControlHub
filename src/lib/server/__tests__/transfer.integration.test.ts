// @vitest-environment node
import { PassThrough } from "node:stream";
import { getLockKeys } from "@/lib/concurrency/advisory-lock";
import { pollFileAgent } from "@/lib/storage/agent-file-queue";
import { holdServerLockForDownload, withServerInUse } from "@/lib/ssh/lifecycle-lock";
import { closeTerminalRegistry, registerTerminalSession } from "../terminal-handover";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { claimNextServerAgentJob, completeServerAgentJob } from "../agent-service";
import { executeCommandWithAgent } from "@/lib/command/agent-dispatch";
import { transferServerToCustomer } from "../transfer";
import { appTimeZoneDateKey } from "@/lib/datetime/time-zone";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("handover with outstanding Agent and proxy access", () => {
  const id = `transfer-${randomUUID()}`;
  const oldTeam = id + "-old";
  const newTeam = id + "-new";
  const tokenHash = "12".repeat(32);
  const actor: SessionPayload = { userId: id, username: id, currentTeamId: null, roles: ["admin"], mustChangePassword: false };
  const transfer = () => transferServerToCustomer(id, newTeam, actor, { previousTeamId: oldTeam, credentialsRotated: true });
  /** A request for the server's lock is queued in PostgreSQL behind its holders. */
  const lockWaiting = async (serverId: string) => {
    const { k1, k2 } = getLockKeys("server-delete", serverId);
    const [row] = await prisma.$queryRaw<Array<{ waiting: boolean }>>`
      SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted AND classid = ${k1 >>> 0}::oid AND objid = ${k2 >>> 0}::oid) AS waiting`;
    return row?.waiting;
  };

  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: [oldTeam, newTeam].map(team => ({ id: team, name: team, slug: team })) });
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.server.create({ data: {
      id, name: id, host: id + ".test", username: "ops", teamId: oldTeam, managementMode: "AGENT",
      agentTokenHash: tokenHash, agentLastSeenAt: new Date(), directGatewayKeyVersion: 3,
    } });
  });

  afterAll(async () => {
    await closeTerminalRegistry();
    await prisma.costEntry.deleteMany({ where: { id: { startsWith: id } } });
    await prisma.server.deleteMany({ where: { id: { in: [id + "-ledger", id + "-busy"] } } });
    await prisma.storageNode.deleteMany({ where: { id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.auditLog.deleteMany({ where: { actorId: id } });
    await prisma.user.deleteMany({ where: { id } });
    await prisma.team.deleteMany({ where: { id: { in: [oldTeam, newTeam] } } });
    await prisma.$disconnect();
  });

  it("moves current and future source rows and their adjustments, preserving prior and unrelated ownership", async () => {
    const serverId = id + "-ledger";
    await prisma.server.create({ data: { id: serverId, name: serverId, host: "ledger.test", username: "ops", teamId: oldTeam } });
    const [year, month] = appTimeZoneDateKey().split("-").map(Number);
    const date = (offset: number) => new Date(Date.UTC(year!, month! - 1 + offset, 1));
    const common = { category: "vps", provider: "fixture", amount: 1, teamId: oldTeam };
    const sources = [-1, 0, 1].map(offset => ({ ...common, id: `${id}-source${offset}`, sourceRef: serverId, sourceType: "server_monthly", effectiveDate: date(offset) }));
    const adjustments = sources.map((s, i) => ({ ...common, id: `${id}-adjust${i-1}`, sourceType: "manual", effectiveDate: date(0), tags: [`adjustment-for:${s.id}`] }));
    const other = { ...sources[1]!, id: id + "-other", sourceRef: id + "-unrelated" };
    await prisma.costEntry.createMany({ data: [...sources, ...adjustments, other] });
    await transferServerToCustomer(serverId, newTeam, actor, { previousTeamId: oldTeam, credentialsRotated: true });
    const ownership = await prisma.costEntry.findMany({ where: { id: { in: [...sources, ...adjustments, other].map(row => row.id) } }, select: { id: true, teamId: true } });
    expect(Object.fromEntries(ownership.map(row => [row.id, row.teamId]))).toEqual({
      [`${id}-source-1`]: oldTeam, [`${id}-adjust-1`]: oldTeam, [other.id]: oldTeam,
      [`${id}-source0`]: newTeam, [`${id}-adjust0`]: newTeam, [`${id}-source1`]: newTeam, [`${id}-adjust1`]: newTeam,
    });
  });

  it("runs ordinary operations on the server side by side, and hands it over once the last has finished", async () => {
    const serverId = id + "-busy";
    await prisma.server.create({ data: { id: serverId, name: serverId, host: "busy.test", username: "ops", teamId: oldTeam } });
    const inside = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const finish = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const work = inside.map((entered, index) => withServerInUse(serverId, async () => {
      entered.resolve();
      await finish[index]!.promise;
    }));
    await Promise.all(inside.map(({ promise }) => promise));
    const handover = transferServerToCustomer(serverId, newTeam, actor, { previousTeamId: oldTeam, credentialsRotated: true });
    await expect.poll(() => lockWaiting(serverId)).toBe(true);
    finish[0]!.resolve();
    await work[0];
    expect(await lockWaiting(serverId)).toBe(true);
    expect((await prisma.server.findUniqueOrThrow({ where: { id: serverId } })).teamId).toBe(oldTeam);
    finish[1]!.resolve();
    await Promise.all([work[1], handover]);
    expect((await prisma.server.findUniqueOrThrow({ where: { id: serverId } })).teamId).toBe(newTeam);
  });

  it("requires a terminal receipt even if the transport has lost its unlogged call", async () => {
    const hash = "34".repeat(32);
    await prisma.storageNode.create({ data: { id, name: id, teamId: oldTeam, driver: "AGENT", basePath: "/",
      agentFileShare: { create: { id, serverId: id, teamId: oldTeam, tokenHash: hash, agentHash: tokenHash } } } });
    const call = await prisma.agentFileCall.create({ data: { shareId: id, tokenHash: hash, payload: { op: "mkdir", path: "work" }, expiresAt: new Date(Date.now() + 60000) } });
    expect(await pollFileAgent(hash, "fixture-root", false)).toEqual({ job: null });
    expect(await pollFileAgent(hash, "fixture-root", true)).toMatchObject({ job: { id: call.id } });
    await prisma.agentFileCall.delete({ where: { id: call.id } });
    expect(await prisma.agentFileWriteFence.count({ where: { serverId: id, callId: call.id } })).toBe(1);
    await expect(transfer()).rejects.toThrow();
    await pollFileAgent(hash, "fixture-root", true, { id: call.id, result: { offset: 0 } });
    expect(await prisma.agentFileWriteFence.count({ where: { serverId: id, callId: call.id } })).toBe(0);
  });

  it("requires the Agent's acknowledgement and a confirmed proxy stop before changing customers", async () => {
    const jobInput = { serverId: id, command: "fixture", timeoutMs: 2000, expectedIdentity: { tokenHash, teamId: oldTeam } };
    const pending = executeCommandWithAgent(jobInput);
    await expect.poll(() => prisma.serverAgentJob.count({ where: { serverId: id, status: "PENDING" } })).toBe(1);
    const claim = await claimNextServerAgentJob(id, tokenHash);
    if (claim.status !== "claimed") throw new Error("the queued job was not claimed: " + claim.status);
    const { job } = claim;
    await expect(transfer()).rejects.toThrow();
    await prisma.serverAgentJob.update({ where: { id: job.id }, data: { status: "CANCELLED" } });
    await expect(transfer()).rejects.toThrow();
    await completeServerAgentJob({ serverId: id, agentTokenHash: tokenHash, jobId: job.id, exitCode: 130 });
    await expect(pending).resolves.toMatchObject({ cancelled: true });

    // A proxy whose stop is not confirmed may still run; only a confirmed stop records "stopped" and clears it.
    const proxy = await prisma.serverFileProxy.create({ data: {
      serverId: id, port: 8080, status: "error", pid: 123, accessToken: "fixture", expiresAt: new Date(0),
    } });
    await expect(transfer()).rejects.toThrow();
    await prisma.serverFileProxy.update({ where: { id: proxy.id }, data: { status: "stopped", pid: null, accessToken: null, expiresAt: null } });
    await prisma.agentInstallSlot.create({ data: { serverId: id, purpose: "unified", payload: { proof: "0".repeat(64) }, expiresAt: new Date(0) } });
    await prisma.agentFileWriteFence.create({ data: { serverId: id, callId: "orphan", tokenHash: "unreachable-agent" } });
    await expect(transfer()).rejects.toThrow();
    const closures = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const release = await Promise.all(closures.map(done => registerTerminalSession(id, done.resolve)));
    const stream = new PassThrough();
    await withServerInUse(id, () => withServerInUse(id, async () => holdServerLockForDownload(stream)));
    const handover = transferServerToCustomer(id, newTeam, actor, { credentialsRotated: true, previousTeamId: oldTeam, fileAgentStopped: true });
    try {
      await expect.poll(() => lockWaiting(id)).toBe(true);
      stream.destroy();
      await Promise.all(closures.map(done => done.promise));
      release[0]!();
      expect((await prisma.server.findUniqueOrThrow({ where: { id } })).teamId).toBe(oldTeam);
    } finally {
      stream.destroy();
      release.forEach(unlock => unlock());
      await handover;
    }
    await expect(prisma.server.findUnique({ where: { id } })).resolves.toMatchObject({
      teamId: newTeam, agentTokenHash: null, directGatewayKeyVersion: 4,
    });
    await expect(executeCommandWithAgent(jobInput)).resolves.toBeNull();
    expect(await prisma.agentInstallSlot.count({ where: { serverId: id } })).toBe(0);
  });
});
