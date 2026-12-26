// @vitest-environment node
import { decodeStructuredMessage } from "@/lib/i18n/structured-message";
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { recoverStaleRunningJobs } from "@/lib/job/service";
import { staleJobHandlers } from "../job-recovery";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("expired job reconciliation", () => {
  const id = randomUUID();
  const staleBefore = new Date("1901-01-01");
  const running = { status: "RUNNING" as const, title: id, attempts: 1, maxAttempts: 1, leaseExpiresAt: new Date("1900-01-01") };
  const secret = { installNoticeCredentials: [{ label: "test", value: "private" }] };

  beforeAll(() => { assertDisposableTestDatabase(); });

  it("acknowledges only the platform attempt that committed the archive, even when offsite delivery was interrupted", async () => {
    const backupId = randomUUID();
    const previous = randomUUID();
    const current = randomUUID();
    const unfinished = randomUUID();
    const other = randomUUID();
    const create = { ...running, type: "backup.create", payload: { backupId } };
    await prisma.job.createMany({ data: [
      { ...create, id: previous }, { ...create, id: current },
      { ...create, id: unfinished, payload: { backupId: unfinished } },
      { ...create, id: other, payload: { backupId: other } },
    ] });
    await prisma.team.create({ data: { id: other, name: other, slug: other } });
    const completedAt = new Date("1899-12-31");
    const archive = { type: "FULL", status: "COMPLETED", filePath: "backups/full.tar.gz", fileSize: "4096", completedAt };
    await prisma.backupRecord.createMany({ data: [
      { ...archive, id: backupId, jobId: current, errorMessage: "offsite upload interrupted" },
      { id: unfinished, jobId: unfinished, type: "FULL", status: "RUNNING", filePath: "backups/pending.tar.gz" },
      { ...archive, id: other, jobId: other, teamId: other, filePath: "backups/other.tar.gz" },
    ] });

    const recover = () => recoverStaleRunningJobs({ staleBefore, handlers: staleJobHandlers });
    const first = await recover();
    expect(first.completed).toEqual([current]);
    expect(first.failed.sort()).toEqual([previous, unfinished, other].sort());
    expect((await recover()).count).toBe(0);
    const result = { backupId, status: archive.status, filePath: archive.filePath, fileSize: archive.fileSize };
    expect(await prisma.job.findUniqueOrThrow({ where: { id: current }, include: { events: true } })).toMatchObject({
      status: "COMPLETED", completedAt, result, errorMessage: null, events: [{ type: "completed", payload: result }],
    });
    expect(await prisma.backupRecord.findUniqueOrThrow({ where: { id: backupId } })).toMatchObject({
      status: "COMPLETED", errorMessage: "offsite upload interrupted", offsiteKey: null, offsiteUploadedAt: null,
    });
  });

  it("rolls back both domain writes together and only reconciles the relay after commit", async () => {
    await prisma.playbook.create({
      data: {
        id, name: id, triggerType: "manual", triggerConfig: {}, steps: [],
        runs: { create: { id, jobId: id, status: "running" } },
      },
    });
    await prisma.server.create({ data: { id, name: id, host: "example.invalid", username: "fixture", tags: [] } });
    await prisma.downloadTask.create({
      data: { id, serverId: id, status: "RUNNING", relayMode: true, transferManifest: {},
        url: "https://example.invalid", targetPath: "/fixture" },
    });
    await prisma.job.createMany({ data: [
      { ...running, id, type: "playbook.run", payload: { runId: id } },
      { ...running, id: id + "-quick", type: "quick_service.lifecycle", payload: secret },
      { ...running, id: id + "-download", type: "download.execute", payload: { taskId: id } },
    ] });
    const afterCommit = vi.fn(staleJobHandlers.afterCommit);
    let handled = 0;
    await expect(recoverStaleRunningJobs({
      staleBefore,
      handlers: {
        async onExhausted(job, tx) {
          await staleJobHandlers.onExhausted(job, tx);
          if (++handled < 3) return;
          expect(await tx.playbookRun.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "failed" });
          expect((await tx.job.findUniqueOrThrow({ where: { id: id + "-quick" } })).payload).toEqual({});
          throw new Error("roll back the recovery transaction");
        },
        afterCommit,
      },
    })).rejects.toThrow("roll back the recovery transaction");
    expect(afterCommit).not.toHaveBeenCalled();
    expect(await prisma.job.count({ where: { title: id, status: "RUNNING" } })).toBe(3);
    expect((await prisma.playbookRun.findUniqueOrThrow({ where: { id } })).status).toBe("running");
    expect((await prisma.job.findUniqueOrThrow({ where: { id: id + "-quick" } })).payload).toEqual(secret);
    expect((await prisma.downloadTask.findUniqueOrThrow({ where: { id } })).status).toBe("RUNNING");

    const recovered = await recoverStaleRunningJobs({ staleBefore, handlers: staleJobHandlers });
    expect(recovered.failed).toEqual(expect.arrayContaining([id, id + "-quick", id + "-download"]));
    expect((await prisma.playbookRun.findUniqueOrThrow({ where: { id } })).status).toBe("failed");
    expect((await prisma.job.findUniqueOrThrow({ where: { id: id + "-quick" } })).payload).toEqual({});
    // The relay update checks for any active job on a separate connection.
    const relay = await prisma.downloadTask.findUniqueOrThrow({ where: { id } });
    expect(relay.status).toBe("FAILED");
    expect(decodeStructuredMessage(relay.errorMessage!)).toEqual({ code: "backend.job.executorHeartbeatExpiredAttemptsExhausted" });
  });
});
