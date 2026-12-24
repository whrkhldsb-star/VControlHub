// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OperationTaskListOptions } from "../dto";
import { listOperationTaskResult } from "../service";

const { findJobs } = vi.hoisted(() => ({ findJobs: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: {
  // The list reads jobs with their details (include); the counts recount by select the jobs a detail decides: none here.
  job: { findMany: (args: { include?: unknown }) => (args.include ? findJobs(args) : []), groupBy: async () => [] },
  commandRequest: { findMany: async () => [], groupBy: async () => [] },
  downloadTask: { findMany: async () => [], groupBy: async () => [] },
  backupRecord: { findMany: async () => [], groupBy: async () => [] },
  deploymentRun: { findMany: async () => [], count: async () => 0 },
  syncJob: { findMany: async () => [], groupBy: async () => [] },
} }));
vi.mock("@/lib/settings/runtime", () => ({ getOperationTaskListLimit: async () => 100 }));

async function listTasks(options: OperationTaskListOptions) {
  return (await listOperationTaskResult(options, { userId: "admin-1", roles: ["admin"], currentTeamId: "team-1" })).tasks;
}

describe("operation task job filtering and folding", () => {
  beforeEach(() => {
    findJobs.mockReset().mockResolvedValue([]);
  });

  it("paginates past fully folded job pages for an older ordinary job", async () => {
    const row = { type: "alert.evaluate", status: "COMPLETED", createdAt: new Date(), updatedAt: new Date(), title: "evaluate" };
    findJobs.mockResolvedValueOnce([{ ...row, id: "a" }, { ...row, id: "b" }])
      .mockResolvedValueOnce([{ ...row, id: "c" }, { ...row, id: "d", type: "ordinary" }]);
    expect((await listTasks({ limit: 2 })).map(task => [task.sourceId, task.foldedCount])).toEqual([["a", 3], ["d", undefined]]);
    expect(findJobs.mock.calls[1]?.[0]).toMatchObject({ cursor: { id: "b" }, skip: 1 });
  });

  it("includes an older failure when attention is limited to pending and failed", async () => {
    const row = { createdAt: new Date(), updatedAt: new Date(), type: "test", title: "work" };
    findJobs.mockResolvedValueOnce([{ ...row, id: "new", status: "PENDING" }])
      .mockResolvedValueOnce([{ ...row, id: "old", status: "FAILED", createdAt: new Date(0) }]);
    expect((await listTasks({ sort: "attention", status: ["pending", "failed"], limit: 1 }))[0]?.sourceId).toBe("old");
    expect(findJobs.mock.calls[1]?.[0].where.AND).toContainEqual({
      OR: expect.arrayContaining([{ status: { in: ["FAILED"] } }]),
    });
  });

  it("folds completed high-frequency alert evaluation jobs without hiding active or failed evaluations", async () => {
    findJobs.mockResolvedValue([
      {
        id: "alert_new",
        type: "alert.evaluate",
        title: "Alert rule evaluation",
        status: "COMPLETED",
        createdAt: new Date("2026-01-04T00:00:00Z"),
        updatedAt: new Date("2026-01-04T00:00:00Z"),
        progress: "Evaluated 2 rules",
        errorMessage: null,
        workerId: null,
        workerHeartbeatAt: null,
        creator: null,
      },
      {
        id: "alert_old",
        type: "alert.evaluate",
        title: "Alert rule evaluation",
        status: "COMPLETED",
        createdAt: new Date("2026-01-03T00:00:00Z"),
        updatedAt: new Date("2026-01-03T00:00:00Z"),
        progress: "Evaluated 1 rule",
        errorMessage: null,
        workerId: null,
        workerHeartbeatAt: null,
        creator: null,
      },
      {
        id: "alert_failed",
        type: "alert.evaluate",
        title: "Alert rule evaluation",
        status: "FAILED",
        createdAt: new Date("2026-01-02T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
        progress: null,
        errorMessage: "SMTP failed",
        workerId: null,
        workerHeartbeatAt: null,
        creator: null,
      },
    ]);

    const tasks = await listTasks({ limit: 10 });

    expect(tasks.map((task) => task.id)).toEqual(["job:alert_new", "job:alert_failed"]);
    expect(tasks[0]).toMatchObject({
      taskType: "alert.evaluate",
      status: "completed",
      foldedCount: 2,
      progress: "Evaluated 2 rules",
    });
    expect(tasks[1]).toMatchObject({
      taskType: "alert.evaluate",
      status: "failed",
      progress: "SMTP failed",
    });
    expect(tasks[1]!.foldedCount).toBeUndefined();
  });

  it("filters tasks by status and durable job type after folding noisy completed jobs", async () => {
    findJobs.mockResolvedValue([
      {
        id: "alert_completed",
        type: "alert.evaluate",
        title: "Alert rule evaluation",
        status: "COMPLETED",
        createdAt: new Date("2026-01-04T00:00:00Z"),
        updatedAt: new Date("2026-01-04T00:00:00Z"),
        progress: "Evaluated 2 rules",
        errorMessage: null,
        workerId: null,
        workerHeartbeatAt: null,
        creator: null,
      },
      {
        id: "alert_failed",
        type: "alert.evaluate",
        title: "Alert rule evaluation",
        status: "FAILED",
        createdAt: new Date("2026-01-03T00:00:00Z"),
        updatedAt: new Date("2026-01-03T00:00:00Z"),
        progress: null,
        errorMessage: "SMTP failed",
        workerId: null,
        workerHeartbeatAt: null,
        creator: null,
      },
      {
        id: "backup_failed",
        type: "backup.create",
        title: "Create backup",
        status: "FAILED",
        createdAt: new Date("2026-01-02T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
        progress: null,
        errorMessage: "backup failed",
        workerId: null,
        workerHeartbeatAt: null,
        creator: null,
      },
    ]);

    const tasks = await listTasks({ limit: 10, status: "failed", taskType: "alert.evaluate" });

    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: "job:alert_failed", status: "failed", taskType: "alert.evaluate", progress: "SMTP failed" });
  });

  it("orders attention tasks before completed tasks when requested", async () => {
    findJobs.mockResolvedValue([
      {
        id: "completed_new",
        type: "backup.create",
        title: "Latest completed task",
        status: "COMPLETED",
        createdAt: new Date("2026-01-05T00:00:00Z"),
        updatedAt: new Date("2026-01-05T00:00:00Z"),
        progress: null,
        errorMessage: null,
        workerId: null,
        workerHeartbeatAt: null,
        creator: null,
      },
      {
        id: "failed_old",
        type: "backup.create",
        title: "Earlier failed task",
        status: "FAILED",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        progress: null,
        errorMessage: "backup failed",
        workerId: null,
        workerHeartbeatAt: null,
        creator: null,
      },
    ]);

    const tasks = await listTasks({ limit: 10, sort: "attention" });

    expect(tasks.map((task) => task.id)).toEqual(["job:failed_old", "job:completed_new"]);
  });
});
