// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { execRemoteCommand } from "@/lib/ssh/client";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { SYNC_CANCELLED_RESULT } from "../cancel";
import { encodeSyncRun } from "../run-receipt";
import { getSyncJob } from "../service-crud";
import { executeSyncJob, reclaimStaleRunningSyncJobs, requestSyncJobCancel } from "../service-runtime";

// Only the cleanup of an abandoned transfer would need remote hosts.
vi.mock("@/lib/ssh/client", () => ({
  buildSshParamsFromServer: vi.fn(async (server: { host: string }) => ({ host: server.host })),
  execRemoteCommand: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
}));

type JobState = { status?: "IDLE" | "RUNNING"; activeRunId?: string; lastSyncResult?: string; cancelRequestedAt?: Date };

const fixtures: string[] = [];

async function createJob(state: JobState = {}) {
  const id = randomUUID();
  fixtures.push(id);
  await prisma.server.createMany({ data: ["a", "b"].map(x => ({ id: id + x, name: x, host: `${id}${x}.invalid`, hostKeySha256: "fixture-pin", username: "fixture", tags: [] })) });
  return prisma.syncJob.create({ data: { name: id, sourceServerId: id + "a", targetServerId: id + "b", sourcePath: "/fixture", targetPath: "/fixture", ...state } });
}

/** A job as a killed worker leaves it: RUNNING under a run nobody renews, with that run's start log still open. */
async function createDeadRun(state: JobState = {}) {
  const job = await createJob({ status: "RUNNING", activeRunId: randomUUID(), ...state });
  const scope = { sourceServerId: job.sourceServerId, sourcePath: job.sourcePath, targetServerId: job.targetServerId, targetPath: job.targetPath };
  await prisma.syncLog.create({ data: { id: job.activeRunId!, syncJobId: job.id, status: "RUNNING", errorMessage: encodeSyncRun({ scope }) } });
  await expireLease(job.id);
  return job;
}

const expireLease = (id: string) => prisma.syncJob.update({ where: { id }, data: { updatedAt: new Date(0) } });
const row = (id: string) => prisma.syncJob.findUniqueOrThrow({ where: { id } });

/** Start a run and hold it inside its transfer; `end` lets the transfer fail by itself. */
async function startRun(jobId: string) {
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const done = executeSyncJob(jobId, { onClaimed: async () => { entered.resolve(); await held.promise; throw new Error("transfer failed"); } });
  done.catch(entered.reject);
  await entered.promise;
  return { end: () => { held.resolve(); return done; } };
}

afterEach(async () => {
  for (const id of fixtures.splice(0)) {
    await prisma.syncJob.deleteMany({ where: { name: id } });
    await prisma.server.deleteMany({ where: { id: { in: [id + "a", id + "b"] } } });
  }
});

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a request to stop a sync belongs to the run it was made for", () => {
  it("is kept apart from the last result and ends with the run it stops", async () => {
    assertDisposableTestDatabase();
    const job = await createJob({ lastSyncResult: "Success: 1 files, 1 KB, 1s" });
    const run = await startRun(job.id);

    await requestSyncJobCancel(job.id);
    expect(await row(job.id)).toMatchObject({ status: "RUNNING", lastSyncResult: "Success: 1 files, 1 KB, 1s", cancelRequestedAt: expect.any(Date) });
    expect(await getSyncJob(job.id)).toMatchObject({ status: "RUNNING", cancelRequestedAt: expect.any(Date) });

    expect(await run.end()).toEqual({ ok: false, status: "IDLE", lastSyncResult: SYNC_CANCELLED_RESULT });
    expect(await row(job.id)).toMatchObject({ status: "IDLE", activeRunId: null, lastSyncResult: SYNC_CANCELLED_RESULT, cancelRequestedAt: null });
    // Nothing is left to stop: a late request is refused and leaves no mark for the next run.
    await expect(requestSyncJobCancel(job.id)).rejects.toBeInstanceOf(ValidationError);
    expect((await row(job.id)).cancelRequestedAt).toBeNull();
  });

  it("is not carried into the next run, however it came to be on an idle job", async () => {
    assertDisposableTestDatabase();
    const job = await createJob({ cancelRequestedAt: new Date() });
    const run = await startRun(job.id);
    expect(await row(job.id)).toMatchObject({ status: "RUNNING", cancelRequestedAt: null });
    // The run ends by its own failure, not as a cancelled one.
    expect(await run.end()).toMatchObject({ ok: false, status: "ERROR" });
  });

  it("is dropped when the run fails before its runner acted on it", async () => {
    assertDisposableTestDatabase();
    const job = await createJob();
    const run = await startRun(job.id);
    // Recorded by another process: this runner would only see it at its next look at the row.
    await prisma.syncJob.update({ where: { id: job.id }, data: { cancelRequestedAt: new Date() } });
    await run.end();
    expect(await row(job.id)).toMatchObject({ activeRunId: null, cancelRequestedAt: null });

    const next = await startRun(job.id);
    expect(await next.end()).toMatchObject({ ok: false, status: "ERROR" });
  });

  it("is dropped when a dead run is recovered, also while the cleanup it owes is not confirmed", async () => {
    assertDisposableTestDatabase();
    const job = await createDeadRun({ cancelRequestedAt: new Date() });

    vi.mocked(execRemoteCommand).mockRejectedValueOnce(new Error("host unreachable"));
    expect(await reclaimStaleRunningSyncJobs()).not.toContain(job.id);
    expect(await row(job.id)).toMatchObject({ status: "RUNNING", activeRunId: `cleanup:${job.activeRunId}`, cancelRequestedAt: null });
    // A run that only removes its leftovers is past stopping: no new request can be recorded on it.
    await expect(requestSyncJobCancel(job.id)).rejects.toBeInstanceOf(ValidationError);

    await expireLease(job.id);
    expect(await reclaimStaleRunningSyncJobs()).toContain(job.id);
    expect(await row(job.id)).toMatchObject({ status: "ERROR", activeRunId: null, cancelRequestedAt: null });

    const next = await startRun(job.id);
    expect(await next.end()).toMatchObject({ ok: false, status: "ERROR" });
  });

  it("leaves no stored text to show for a job the previous release was stopping when it was replaced", async () => {
    assertDisposableTestDatabase();
    // That release wrote the request into the last result; its runner died with the old process.
    const job = await createDeadRun({ lastSyncResult: "Cancel requested" });
    expect(await getSyncJob(job.id)).toMatchObject({ status: "RUNNING", lastSyncResult: null, cancelRequestedAt: null });

    expect(await reclaimStaleRunningSyncJobs()).toContain(job.id);
    const interrupted = "Failed: interrupted sync; temporary SSH credential cleanup completed";
    expect(await row(job.id)).toMatchObject({ status: "ERROR", lastSyncResult: interrupted, cancelRequestedAt: null });
    expect(await getSyncJob(job.id)).toMatchObject({ status: "ERROR", lastSyncResult: interrupted });
  });
});
