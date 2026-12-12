// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { recoverStaleRunningJobs } from "@/lib/job/service";
import { oneFileAtATime } from "@/test/helpers/one-file-at-a-time";
import { staleJobHandlers } from "../job-recovery";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("expired job reconciliation", () => {
  oneFileAtATime("stale-job-recovery");
  const id = randomUUID();
  const staleBefore = new Date("1901-01-01");
  const secret = { installNoticeCredentials: [{ label: "test", value: "private" }] };

  beforeAll(async () => {
    const database = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) || !/audit|test|_ci/.test(database.pathname)) {
      throw new Error("Requires a disposable loopback test database");
    }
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
    const running = { status: "RUNNING" as const, title: id, attempts: 1, maxAttempts: 1, leaseExpiresAt: new Date("1900-01-01") };
    await prisma.job.createMany({ data: [
      { ...running, id, type: "playbook.run", payload: { runId: id } },
      { ...running, id: id + "-quick", type: "quick_service.lifecycle", payload: secret },
      { ...running, id: id + "-download", type: "download.execute", payload: { taskId: id } },
    ] });
  });

  afterAll(async () => {
    await prisma.job.deleteMany({ where: { title: id } });
    await prisma.playbook.deleteMany({ where: { id } });
    await prisma.server.deleteMany({ where: { id } });
    await prisma.$disconnect();
  });

  it("rolls back both domain writes together and only reconciles the relay after commit", async () => {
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
    expect(relay.errorMessage).toBe("Backend executor heartbeat expired after exhausting attempts");
  });
});
