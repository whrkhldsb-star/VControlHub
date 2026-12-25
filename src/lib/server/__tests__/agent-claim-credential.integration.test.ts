// @vitest-environment node
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { SessionPayload } from "@/lib/auth/session";
import { LOG_RETENTION_TABLES } from "@/lib/data-retention/log-retention";
import { prisma } from "@/lib/db";
import { ConflictError } from "@/lib/errors";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { awaitPreviousAgentIdle, claimNextServerAgentJob, completeServerAgentJob, heartbeatServerAgentJob, issueServerAgentToken } from "../agent-service";
import { previousAgentBusy, tokenHash } from "../agent/identity";
import { AGENT_JOB_SETTLED, AGENT_JOB_STILL_ACTIVE } from "../agent/job-receipts";
import { RELEASED_AGENT_JOB_STDERR, resolveUnknownOutcomeAgentJobs } from "../agent/unknown-outcome";
import { getServerDeletionImpact } from "../service-deletion-impact";
import { previewServerTransfer } from "../transfer";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A claimed job's receipt can come only over the credential that claimed it. Work claimed under a credential
 * the server no longer holds can never be reported: it must not hold up the next handover, a Linux profile
 * change, the server's deletion or retention forever. Work the current credential still owes keeps doing so,
 * until it is reported or an administrator releases it.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("Agent jobs fenced by their claim credential (PostgreSQL)", () => {
  const id = `claimcred${randomUUID().slice(0, 8)}`;
  const admin: SessionPayload = {
    userId: id, username: id, roles: ["admin"], permissions: ["server:write"], currentTeamId: null, mustChangePassword: false,
  };
  const current = tokenHash(`vca_${id}_${"c".repeat(43)}`);
  const retired = tokenHash(`vca_${id}_${"r".repeat(43)}`);
  const job = (suffix: string, data: Record<string, unknown>) =>
    prisma.serverAgentJob.create({ data: { id: `${id}-${suffix}`, serverId: id, command: "true", timeoutMs: 60_000, ...data } });
  const unfinished = async () => (await getServerDeletionImpact(id)).unfinishedAgentJobs;
  const prunable = async () => (await LOG_RETENTION_TABLES.serverAgentJob.find(new Date(Date.now() - 30 * DAY_MS), 100))
    .map(row => row.id).filter(jobId => jobId.startsWith(id)).sort();
  let migrated = false;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    // Check the ledger so a missing trigger fails on migrated schemas and only db push skips rotation.
    const ledger = await prisma.$queryRaw<unknown[]>`SELECT 1 WHERE to_regclass('_prisma_migrations') IS NOT NULL`;
    migrated = ledger.length > 0;
    await prisma.user.create({ data: { id, username: id, passwordHash: "unused" } });
    await prisma.server.create({ data: { id, name: id, host: `${id}.invalid`, username: "root", tags: [], managementMode: "AGENT" } });
  });
  beforeEach(async () => {
    await prisma.serverAgentJob.deleteMany({ where: { serverId: id } });
    await prisma.server.update({ where: { id }, data: { managementMode: "AGENT", agentTokenHash: current, agentLastSeenAt: new Date() } });
  });

  it("records the claiming credential, and the handover waits until that credential reports the job", async () => {
    await job("run", {});
    const claim = await claimNextServerAgentJob(id, current);
    expect(claim).toMatchObject({ status: "claimed", job: { id: `${id}-run` } });
    expect(await prisma.serverAgentJob.findUnique({ where: { id: `${id}-run` } })).toMatchObject({ status: "CLAIMED", claimTokenHash: current });
    expect(await previousAgentBusy(prisma, id)).toBe(true);
    await expect(awaitPreviousAgentIdle(id, Date.now())).rejects.toMatchObject({ status: 409 });
    expect(await unfinished()).toBe(1);

    await expect(completeServerAgentJob({ serverId: id, agentTokenHash: current, jobId: `${id}-run`, exitCode: 0 })).resolves.toBe(true);
    expect(await previousAgentBusy(prisma, id)).toBe(false);
    expect(await unfinished()).toBe(0);
  });

  it("keeps an expired lease of the current credential as a cancellation request it still owes", async () => {
    const old = new Date(Date.now() - 60 * DAY_MS);
    await job("lease", { status: "CLAIMED", claimTokenHash: current, claimedAt: old, leaseExpiresAt: new Date(Date.now() - 1_000), createdAt: old });
    await expect(claimNextServerAgentJob(id, current)).resolves.toEqual({ status: "idle" });
    expect(await prisma.serverAgentJob.findUnique({ where: { id: `${id}-lease` } }))
      .toMatchObject({ status: "CANCELLED", completedAt: null, claimTokenHash: current });
    // The Agent may still stop the process and acknowledge: the handover, deletion and retention wait for it.
    expect(await previousAgentBusy(prisma, id)).toBe(true);
    expect(await unfinished()).toBe(1);
    expect(await prunable()).toEqual([]);
    // A silent Agent was stopped by its installer: its work keeps an unknown outcome and no longer holds the handover.
    await prisma.server.update({ where: { id }, data: { agentLastSeenAt: new Date(Date.now() - 10 * 60_000) } });
    expect(await previousAgentBusy(prisma, id)).toBe(false);
  });

  it("stops waiting for work claimed under a credential the server no longer holds", async () => {
    const old = new Date(Date.now() - 60 * DAY_MS);
    await job("lost", { status: "CANCELLED", claimTokenHash: current, claimedAt: old, createdAt: old, stderr: "Agent job lease expired" });
    await job("running", { status: "CLAIMED", claimTokenHash: current, claimedAt: old, createdAt: old, leaseExpiresAt: new Date(Date.now() + 30_000) });
    expect(await unfinished()).toBe(2);
    // A new credential is issued; the Agent that receives it polls right away.
    await issueServerAgentToken(id);
    await prisma.server.update({ where: { id }, data: { agentLastSeenAt: new Date() } });
    expect(await prisma.serverAgentJob.findUnique({ where: { id: `${id}-running` } })).toMatchObject({ status: "CANCELLED", completedAt: null });
    expect(await previousAgentBusy(prisma, id)).toBe(false);
    await expect(awaitPreviousAgentIdle(id, Date.now())).resolves.toBeUndefined();
    expect(await unfinished()).toBe(0);
    expect(await prunable()).toEqual([`${id}-lost`, `${id}-running`]);
    const removed = await LOG_RETENTION_TABLES.serverAgentJob.remove([`${id}-lost`, `${id}-running`], new Date(Date.now() - 30 * DAY_MS));
    expect(removed.count).toBe(2);
  });

  it("clears the text of settled work after a day, and keeps that of work the current credential still owes", async () => {
    const old = new Date(Date.now() - 2 * DAY_MS);
    await job("done", { status: "COMPLETED", completedAt: old, createdAt: old, command: "printf secret" });
    await job("owed", { status: "CANCELLED", claimTokenHash: current, claimedAt: old, createdAt: old, command: "printf owed" });
    await job("today", { status: "COMPLETED", completedAt: new Date(), command: "printf today" });
    const texts = LOG_RETENTION_TABLES.serverAgentJobCommand;
    const dayAgo = new Date(Date.now() - DAY_MS);
    const ours = async () => (await texts.find(dayAgo, 2_000)).map(row => row.id).filter(jobId => jobId.startsWith(id));
    expect(await ours()).toEqual([`${id}-done`]);
    expect((await texts.remove([`${id}-done`, `${id}-owed`, `${id}-today`], dayAgo)).count).toBe(1);
    expect(await ours()).toEqual([]);
    expect(await prisma.serverAgentJob.findMany({ where: { serverId: id }, orderBy: { id: "asc" }, select: { id: true, command: true } })).toEqual([
      { id: `${id}-done`, command: "[redacted]" }, { id: `${id}-owed`, command: "printf owed" }, { id: `${id}-today`, command: "printf today" },
    ]);
  });

  it("rechecks at deletion time that retention may still remove the job", async () => {
    const old = new Date(Date.now() - 60 * DAY_MS);
    await job("request", { status: "CANCELLED", claimTokenHash: retired, claimedAt: old, createdAt: old });
    expect(await prunable()).toEqual([`${id}-request`]);
    // The server takes that credential back before the batch deletes: the job may be reported again.
    await prisma.server.update({ where: { id }, data: { agentTokenHash: retired } });
    expect((await LOG_RETENTION_TABLES.serverAgentJob.remove([`${id}-request`], new Date(Date.now() - 30 * DAY_MS))).count).toBe(0);
    expect(await prisma.serverAgentJob.count({ where: { id: `${id}-request` } })).toBe(1);
  });

  it("guards claims and unacknowledged stops written by a rolled-back hub until a real receipt", async () => {
    const old = new Date(Date.now() - 60 * DAY_MS);
    await job("rollback", { status: "CLAIMED", claimedAt: old, createdAt: old });
    await job("stopping", { status: "CANCELLED", claimedAt: old, createdAt: old });
    expect(await previousAgentBusy(prisma, id)).toBe(true);
    expect(await unfinished()).toBe(2);
    expect((await previewServerTransfer(id, admin)).blockers).toContainEqual({ kind: "unfinishedAgentJobs", count: 2 });
    expect(await prunable()).toEqual([]);
    expect((await LOG_RETENTION_TABLES.serverAgentJob.remove([`${id}-rollback`], new Date())).count).toBe(0);
    await completeServerAgentJob({ serverId: id, agentTokenHash: current, jobId: `${id}-rollback`, exitCode: 0 });
    expect(await unfinished()).toBe(1);
  });

  it("binds a rolled-back hub's outstanding stop to the retiring credential on rotation", async context => {
    if (!migrated) context.skip();
    await job("stopping", { status: "CANCELLED", claimedAt: new Date() });
    const replacement = tokenHash(await issueServerAgentToken(id));
    await completeServerAgentJob({ serverId: id, agentTokenHash: replacement, jobId: `${id}-stopping`, exitCode: 130 });
    expect(await prisma.serverAgentJob.findUnique({ where: { id: `${id}-stopping` } }))
      .toMatchObject({ claimTokenHash: current, completedAt: null, status: "CANCELLED" });
    expect(await unfinished()).toBe(0);
  });

  it.each(["CLAIMED", "CANCELLED"])("refuses a replacement credential's lease and receipt for a %s job", async status => {
    const { id: jobId } = await job("earlier", { status, claimTokenHash: retired, claimedAt: new Date() });
    const identity = { serverId: id, agentTokenHash: current, jobId };
    await heartbeatServerAgentJob(identity);
    await completeServerAgentJob({ ...identity, exitCode: status === "CLAIMED" ? 0 : 130, stdout: "wrong claimant" });
    expect(await prisma.serverAgentJob.findUnique({ where: { id: jobId } })).toMatchObject({
      status, claimTokenHash: retired, leaseExpiresAt: null, stdout: null, completedAt: null,
    });
  });

  it("counts a pending job toward deletion only while an Agent may still claim it", async () => {
    await job("expired", { createdAt: new Date(Date.now() - 2 * 3_600_000) });
    expect(await unfinished()).toBe(0);
    await job("live", {});
    expect(await unfinished()).toBe(1);
    expect(await prunable()).toEqual([]);
  });

  it("classifies every job as either still active or settled, never both", async () => {
    const old = new Date(Date.now() - 2 * 3_600_000);
    await job("pending-live", {});
    await job("pending-expired", { createdAt: old });
    for (const status of ["COMPLETED", "FAILED"] as const) await job(status, { status, completedAt: old });
    await job("cancelled-acknowledged", { status: "CANCELLED", completedAt: old, claimedAt: old });
    await job("cancelled-unclaimed", { status: "CANCELLED", completedAt: old });
    for (const claimTokenHash of [current, retired, null]) {
      const suffix = claimTokenHash === current ? "current" : claimTokenHash ? "retired" : "rollback";
      await job(`claimed-${suffix}`, { status: "CLAIMED", claimTokenHash, claimedAt: old });
      await job(`requested-${suffix}`, { status: "CANCELLED", claimTokenHash, claimedAt: old });
    }
    await job("released", { status: "CANCELLED", claimTokenHash: current, claimedAt: old, outcomeResolvedAt: old });
    await job("released-rollback", { status: "CANCELLED", claimTokenHash: null, claimedAt: old, outcomeResolvedAt: old });
    const classify = () => prisma.$queryRaw<Array<{ id: string; active: boolean; settled: boolean }>>`
      SELECT j.id, ${AGENT_JOB_STILL_ACTIVE} AS active, ${AGENT_JOB_SETTLED} AS settled
      FROM server_agent_jobs j JOIN servers s ON s.id = j."serverId" WHERE j."serverId" = ${id}`;
    const active = (rows: Awaited<ReturnType<typeof classify>>) => rows.filter(row => row.active).map(row => row.id.slice(id.length + 1)).sort();
    const rows = await classify();
    expect(rows).toHaveLength(14);
    for (const row of rows) expect(row.active, row.id).toBe(!row.settled);
    expect(active(rows)).toEqual(["claimed-current", "claimed-rollback", "pending-live", "requested-current", "requested-rollback"]);
    // Without an Agent credential nothing claimed can be reported any more.
    await prisma.server.update({ where: { id }, data: { managementMode: "DIRECT", agentTokenHash: null } });
    const direct = await classify();
    for (const row of direct) expect(row.active, row.id).toBe(!row.settled);
    expect(active(direct)).toEqual(["pending-live"]);
  });

  it("releases stuck jobs of the current credential only after the administrator confirms their digest", async () => {
    const old = new Date(Date.now() - 3_600_000);
    await job("unacknowledged", { status: "CANCELLED", claimTokenHash: current, claimedAt: old, createdAt: old, exitCode: 124 });
    await job("unheartbeated", { status: "CLAIMED", claimTokenHash: current, claimedAt: old, createdAt: old, leaseExpiresAt: new Date(Date.now() - 1_000) });
    await job("heartbeated", { status: "CLAIMED", claimTokenHash: current, claimedAt: old, createdAt: old, leaseExpiresAt: new Date(Date.now() + 30_000) });
    await job("retired", { status: "CANCELLED", claimTokenHash: retired, claimedAt: old, createdAt: old });

    const review = await resolveUnknownOutcomeAgentJobs(id, admin, {}).catch((error: unknown) => error);
    expect(review).toBeInstanceOf(ConflictError);
    const { count, confirmDigest } = (review as ConflictError).details as { count: number; confirmDigest: string };
    expect(count).toBe(2);
    await expect(resolveUnknownOutcomeAgentJobs(id, admin, { remoteWorkStopped: true, confirmDigest: "0".repeat(64) })).rejects.toBeInstanceOf(ConflictError);
    await expect(resolveUnknownOutcomeAgentJobs(id, admin, { confirmDigest })).rejects.toBeInstanceOf(ConflictError);
    expect(await unfinished()).toBe(3);

    await expect(resolveUnknownOutcomeAgentJobs(id, admin, { remoteWorkStopped: true, confirmDigest })).resolves.toEqual({ serverId: id, releasedJobs: 2 });
    for (const suffix of ["unacknowledged", "unheartbeated"]) {
      // No receipt is invented: command recovery and a waiting caller still read an unknown outcome.
      expect(await prisma.serverAgentJob.findUnique({ where: { id: `${id}-${suffix}` } })).toMatchObject({
        status: "CANCELLED", completedAt: null, claimTokenHash: current, outcomeResolvedAt: expect.any(Date), stderr: RELEASED_AGENT_JOB_STDERR,
      });
    }
    expect(await prisma.serverAgentJob.findUnique({ where: { id: `${id}-heartbeated` } })).toMatchObject({ status: "CLAIMED", claimTokenHash: current });
    expect(await prisma.auditLog.findFirst({ where: { actorId: id, action: "server.update" } })).toMatchObject({
      severity: "CRITICAL",
      detail: { serverId: id, operation: "resolve-unknown-outcome-agent-jobs", jobIds: [`${id}-unacknowledged`, `${id}-unheartbeated`], releasedJobs: 2 },
    });
    // The job the Agent still heartbeats keeps the handover waiting until it is reported.
    expect(await previousAgentBusy(prisma, id)).toBe(true);
    expect(await unfinished()).toBe(1);
    await completeServerAgentJob({ serverId: id, agentTokenHash: current, jobId: `${id}-heartbeated`, exitCode: 0 });
    expect(await previousAgentBusy(prisma, id)).toBe(false);
    await expect(resolveUnknownOutcomeAgentJobs(id, admin, {})).resolves.toEqual({ serverId: id, releasedJobs: 0 });
    // A report that arrives after all is kept.
    await completeServerAgentJob({ serverId: id, agentTokenHash: current, jobId: `${id}-unacknowledged`, exitCode: 130 });
    expect(await prisma.serverAgentJob.findUnique({ where: { id: `${id}-unacknowledged` } })).toMatchObject({ status: "CANCELLED", exitCode: 130, completedAt: expect.any(Date) });
    const replacement = tokenHash(await issueServerAgentToken(id));
    await completeServerAgentJob({ serverId: id, agentTokenHash: replacement, jobId: `${id}-unheartbeated`, exitCode: 0 });
    expect(await prisma.serverAgentJob.findUnique({ where: { id: `${id}-unheartbeated` } })).toMatchObject({
      claimTokenHash: current, completedAt: null, outcomeResolvedAt: expect.any(Date),
    });
  });

  it("attributes work claimed before the column existed to the current credential unless a switch retired it", async () => {
    const migration = readFileSync(path.resolve("prisma/migrations/20261213030000_server_agent_job_claim_credential/migration.sql"), "utf8");
    const backfill = migration.match(/^UPDATE "server_agent_jobs"[\s\S]*?;$/gm)!;
    expect(backfill).toHaveLength(2);
    const before = new Date(Date.now() - 60_000);
    const { capabilitySince } = await prisma.server.update({
      where: { id }, data: migrated ? { port: 2222 } : { capabilitySince: new Date() },
    });
    expect(capabilitySince!.getTime()).toBeGreaterThan(before.getTime());
    const after = new Date();
    await job("claimed", { status: "CLAIMED", claimedAt: before });
    await job("requested", { status: "CANCELLED", claimedAt: after, stderr: "Agent job lease expired; awaiting Agent cancellation acknowledgement" });
    await job("switched", { status: "CANCELLED", claimedAt: after, stderr: "Management mode changed after dispatch; remote outcome unknown" });
    await job("earlier", { status: "CANCELLED", claimedAt: before, stderr: "Agent job lease expired; awaiting Agent cancellation acknowledgement" });
    await job("finished", { status: "COMPLETED", claimedAt: after, completedAt: after });
    // Scoped to this suite's server: the statement is the migration's own.
    for (const statement of backfill) await prisma.$executeRawUnsafe(statement.replace(/;$/, ' AND "serverId" = $1'), id);
    const rows = await prisma.serverAgentJob.findMany({ where: { serverId: id }, select: { id: true, claimTokenHash: true } });
    expect(Object.fromEntries(rows.map(row => [row.id.slice(id.length + 1), row.claimTokenHash]))).toEqual({
      claimed: current, requested: current, switched: null, earlier: current, finished: null,
    });
    expect(await unfinished()).toBe(3);
    await completeServerAgentJob({ serverId: id, agentTokenHash: current, jobId: `${id}-switched`, exitCode: 130 });
    expect(await prisma.serverAgentJob.findUnique({ where: { id: `${id}-switched` } }))
      .toMatchObject({ outcomeResolvedAt: expect.any(Date), completedAt: null });
  });

  it("releases an unacknowledged rollback claim once without fabricating a result or claiming credential", async () => {
    const old = new Date(Date.now() - 60 * DAY_MS);
    const { id: jobId } = await job("lost-rollback", { status: "CANCELLED", claimedAt: old, createdAt: old });
    const review = await resolveUnknownOutcomeAgentJobs(id, admin, {}).catch((error: unknown) => error);
    expect(review).toBeInstanceOf(ConflictError);
    const { confirmDigest } = (review as ConflictError).details as { confirmDigest: string };
    await expect(resolveUnknownOutcomeAgentJobs(id, admin, { remoteWorkStopped: true, confirmDigest })).resolves.toMatchObject({ releasedJobs: 1 });
    await expect(resolveUnknownOutcomeAgentJobs(id, admin, {})).resolves.toMatchObject({ releasedJobs: 0 });
    expect(await prisma.serverAgentJob.findUnique({ where: { id: jobId } })).toMatchObject({
      outcomeResolvedAt: expect.any(Date), claimTokenHash: null, completedAt: null, exitCode: null,
    });
    expect(await previousAgentBusy(prisma, id)).toBe(false);
    expect(await unfinished()).toBe(0);
    expect((await previewServerTransfer(id, admin)).blockers).toEqual([]);
    expect(await prunable()).toEqual([jobId]);
  });
});
