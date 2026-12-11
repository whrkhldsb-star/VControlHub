import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerHealth } from "@/lib/health/service-types";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    playbookFindMany: vi.fn(),
    playbookFindUnique: vi.fn(),
    playbookUpdateMany: vi.fn(),
    playbookUpdate: vi.fn(),
    teamCount: vi.fn(),
    serverFindMany: vi.fn(),
    transaction: vi.fn(),
    tryAcquireAdvisoryLock: vi.fn(),
    releaseLock: vi.fn(),
    queuePlaybookRunWithClient: vi.fn(),
    auditSystemAction: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    playbook: {
      findMany: mocks.playbookFindMany,
      findUnique: mocks.playbookFindUnique,
      updateMany: mocks.playbookUpdateMany,
      update: mocks.playbookUpdate,
    },
    server: { findMany: mocks.serverFindMany },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  tryAcquireAdvisoryLock: mocks.tryAcquireAdvisoryLock,
}));
vi.mock("@/lib/audit/service", () => ({ auditSystemAction: mocks.auditSystemAction }));
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ warn: mocks.warn }) }));
vi.mock("../run-queue", () => ({ queuePlaybookRunWithClient: mocks.queuePlaybookRunWithClient }));
vi.mock("../trigger-utils", { spy: true });

import { computeNextPlaybookCronRun } from "../trigger-utils";
import {
  dispatchDueCronPlaybook,
  dispatchDueCronPlaybooks,
  dispatchMetricPlaybooksForHealthOverview,
  initializeCronPlaybookSchedule,
  initializeUnscheduledCronPlaybooks,
} from "../trigger-service";

const dueAt = new Date("2026-08-20T19:00:00.000Z"); // 03:00 Asia/Shanghai
const now = new Date("2026-08-20T19:00:10.000Z");

type CronSchedule = { nextRunAt: Date | null; triggerConfig: { expression: string; parkedCronExpression?: string } };

function cronPlaybook(overrides: Record<string, unknown> = {}) {
  return {
    id: "pb-cron",
    name: "Nightly cleanup",
    triggerType: "cron",
    triggerConfig: { expression: "0 3 * * *" },
    steps: [],
    chainRetry: 0,
    enabled: true,
    updatedAt: dueAt,
    nextRunAt: dueAt,
    lastTriggeredAt: null,
    metricMatchState: null,
    createdById: "user-1",
    teamId: "team-1",
    ...overrides,
  };
}

function metricPlaybook(metricMatchState: unknown = null) {
  return {
    id: "pb-metric",
    name: "CPU remediation",
    triggerType: "metric",
    triggerConfig: { metric: "cpu_usage", operator: "gt", threshold: 80 },
    steps: [],
    chainRetry: 0,
    enabled: true,
    nextRunAt: null,
    lastTriggeredAt: null,
    metricMatchState,
    createdById: "user-1",
    teamId: "team-1",
  };
}

describe("Playbook automatic trigger dispatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.releaseLock.mockResolvedValue(undefined);
    mocks.tryAcquireAdvisoryLock.mockResolvedValue(mocks.releaseLock);
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback({
      playbook: {
        findUnique: mocks.playbookFindUnique,
        updateMany: mocks.playbookUpdateMany,
        update: mocks.playbookUpdate,
      },
      server: { findMany: mocks.serverFindMany },
      team: { count: mocks.teamCount },
    }));
    mocks.teamCount.mockResolvedValue(0);
    mocks.playbookUpdateMany.mockResolvedValue({ count: 1 });
    mocks.playbookUpdate.mockResolvedValue({});
    mocks.queuePlaybookRunWithClient.mockResolvedValue({ created: true, run: { id: "run-1" } });
    mocks.auditSystemAction.mockResolvedValue(undefined);
  });

  it.each(["playbook", "host"])("discards a metric sample when its %s moves between discovery and dispatch", async (moved) => {
    mocks.playbookFindMany.mockResolvedValue([{ id: "pb-metric", teamId: "team-1" }]);
    mocks.playbookFindUnique.mockResolvedValue({ ...metricPlaybook(), teamId: moved === "playbook" ? "team-2" : "team-1" });
    mocks.serverFindMany.mockResolvedValueOnce([{ id: "s", teamId: "team-1" }]).mockResolvedValue([]);
    const sample: ServerHealth = { serverId: "s", serverName: "server", host: "local", enabled: true, cpu: 96, status: "warning", lastCheck: now.toISOString() };
    expect(await dispatchMetricPlaybooksForHealthOverview([sample], now)).toEqual({ evaluated: 1, dispatched: 0 });
    expect(mocks.playbookUpdate).not.toHaveBeenCalled();
    expect(mocks.queuePlaybookRunWithClient).not.toHaveBeenCalled();
    expect(mocks.auditSystemAction).not.toHaveBeenCalled();
    if (moved === "host") expect(mocks.serverFindMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ teamId: "team-1", enabled: true, id: { in: ["s"] } }),
    }));
  });

  it("cannot advance a schedule or enqueue its run when the claim is gone inside the transaction", async () => {
    const check = vi.fn().mockResolvedValue([]);
    mocks.transaction.mockImplementationOnce(async (work) => work({ $queryRaw: check, playbook: { findUnique: mocks.playbookFindUnique } }));
    const claim = { jobId: "tick", workerId: "worker", attempts: 2, signal: new AbortController().signal };
    await expect(dispatchDueCronPlaybook({ playbookId: "pb-cron", dueAt, now, claim })).rejects.toMatchObject({ name: "LeaseLostError" });
    expect(check).toHaveBeenCalled();
    expect(mocks.playbookUpdateMany).not.toHaveBeenCalled();
    expect(mocks.queuePlaybookRunWithClient).not.toHaveBeenCalled();
    expect(mocks.releaseLock).toHaveBeenCalled();
  });

  it("initializes a legacy Cron playbook without replaying historical occurrences", async () => {
    mocks.playbookFindUnique.mockResolvedValue(cronPlaybook({ nextRunAt: null }));

    await expect(initializeCronPlaybookSchedule("pb-cron", now)).resolves.toBe(true);

    expect(mocks.playbookUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "pb-cron", nextRunAt: null }),
      data: { nextRunAt: new Date("2026-08-21T19:00:00.000Z") },
    }));
    expect(mocks.queuePlaybookRunWithClient).not.toHaveBeenCalled();
  });

  it("one playbook whose schedule cannot be computed does not stop the others from initializing", async () => {
    // An imported expression with no next date: cron-parser throws. It threw
    // out of the sweep, and the worker tick (initialize, then dispatch) failed
    // before dispatching any Cron playbook.
    const broken = cronPlaybook({ id: "pb-broken", nextRunAt: null, triggerConfig: { expression: "0 0 30 2 *" } });
    const valid = cronPlaybook({ nextRunAt: null });
    mocks.playbookFindMany.mockResolvedValueOnce([broken, valid]);
    mocks.playbookFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => where.id === broken.id ? broken : valid);

    await expect(initializeUnscheduledCronPlaybooks(now)).resolves.toBe(1);

    expect(mocks.playbookUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.playbookUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "pb-broken", nextRunAt: null }),
      data: { nextRunAt: null, triggerConfig: { expression: "0 0 30 2 *", parkedCronExpression: "0 0 30 2 *" } },
    });
    expect(mocks.playbookUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "pb-cron" }),
    }));
  });

  it.each(["dispatch", "initialize"])('parks once during %s; three unchanged sweeps take no locks and never reparse or write', async (first) => {
    const expression = "  61   3 *  * * ";
    const row: CronSchedule & { id: string; updatedAt: Date } = { id: "pb-cron", updatedAt: dueAt,
      nextRunAt: first === "dispatch" ? dueAt : null, triggerConfig: { expression } };
    mocks.playbookFindUnique.mockImplementation(() => ({ ...cronPlaybook(), ...row }));
    mocks.playbookFindMany.mockImplementation(() => row.nextRunAt ? [] : [{ id: row.id, triggerConfig: row.triggerConfig }]);
    mocks.playbookUpdateMany.mockImplementation(({ data }) => { Object.assign(row, data); return { count: 1 }; });

    if (first === "dispatch") {
      await expect(dispatchDueCronPlaybook({ playbookId: row.id, dueAt, now })).resolves.toEqual({ dispatched: false, advanced: false, invalidSchedule: true });
    } else {
      await expect(initializeUnscheduledCronPlaybooks(now)).resolves.toBe(0);
    }
    expect(row).toMatchObject({ nextRunAt: null, triggerConfig: { expression, parkedCronExpression: "61 3 * * *" } });
    expect(mocks.playbookUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ updatedAt: row.updatedAt }) }));
    // Read the persisted marker on each sweep, including after a cosmetic whitespace change by a legacy writer.
    row.triggerConfig.expression = "61 3  * * *";
    for (let tick = 1; tick <= 3; tick++) {
      await expect(initializeUnscheduledCronPlaybooks(new Date(now.getTime() + tick * 60_000))).resolves.toBe(0);
    }
    expect(mocks.tryAcquireAdvisoryLock).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(computeNextPlaybookCronRun).toHaveBeenCalledTimes(1);
    expect(mocks.playbookUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledTimes(1);
    expect(mocks.queuePlaybookRunWithClient).not.toHaveBeenCalled();

    // A new expression must recover even if a legacy writer did not know to clear the marker.
    row.triggerConfig.expression = "0 3 * * *";
    await expect(initializeUnscheduledCronPlaybooks(now)).resolves.toBe(1);
    const next = new Date("2026-08-21T19:00:00.000Z");
    expect(row.nextRunAt).toEqual(next);
    expect(row.triggerConfig).toEqual({ expression: "0 3 * * *" });
    await expect(dispatchDueCronPlaybook({ playbookId: row.id, dueAt: next, now: next })).resolves.toEqual({ dispatched: true, advanced: true });
    expect(mocks.queuePlaybookRunWithClient).toHaveBeenCalledTimes(1);
  });

  it("rechecks the parked revision under the lock if another tick parked it after discovery", async () => {
    const expression = "61 3 * * *";
    mocks.playbookFindMany.mockResolvedValueOnce([{ id: "pb-cron", triggerConfig: { expression } }]);
    mocks.playbookFindUnique.mockResolvedValueOnce(cronPlaybook({ nextRunAt: null, triggerConfig: { expression, parkedCronExpression: expression } }));
    await expect(initializeUnscheduledCronPlaybooks(now)).resolves.toBe(0);
    expect(computeNextPlaybookCronRun).not.toHaveBeenCalled();
    expect(mocks.playbookUpdateMany).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it("one failing due playbook does not stop the dispatch of the others", async () => {
    mocks.playbookFindMany.mockResolvedValueOnce([
      { id: "pb-a", nextRunAt: dueAt },
      { id: "pb-cron", nextRunAt: dueAt },
    ]);
    mocks.playbookFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => cronPlaybook({ id: where.id }));
    mocks.queuePlaybookRunWithClient
      .mockRejectedValueOnce(new Error("invalid steps"))
      .mockResolvedValueOnce({ created: true, run: { id: "run-2" } });

    await expect(dispatchDueCronPlaybooks(now)).resolves.toEqual({ dispatched: 1, advanced: 1 });
    expect(mocks.queuePlaybookRunWithClient).toHaveBeenCalledTimes(2);
  });

  it("pages a sweep of more than one page by id, so the playbook after a handled one is not passed over", async () => {
    // A handled playbook leaves both filters (it gets a next run / a later next run). The sweeps paged with a
    // cursor on the last handled row plus skip 1: Prisma then starts after the first row that still matches and
    // skips the one after it, so one playbook per 500 waited for the following tick.
    const firstPage = Array.from({ length: 500 }, (_, index) => ({ id: `pb-${String(index).padStart(4, "0")}`, nextRunAt: dueAt }));
    mocks.playbookFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => cronPlaybook({ id: where.id }));

    mocks.playbookFindMany.mockResolvedValueOnce(firstPage).mockResolvedValueOnce([{ id: "pb-0500", nextRunAt: dueAt }]);
    await expect(dispatchDueCronPlaybooks(now)).resolves.toEqual({ dispatched: 501, advanced: 501 });
    const dispatchQueries = mocks.playbookFindMany.mock.calls.map((call) => call[0] as { where: { id?: unknown }; cursor?: unknown; skip?: unknown });
    expect(dispatchQueries).toHaveLength(2);
    expect(dispatchQueries[0]!.where.id).toBeUndefined();
    expect(dispatchQueries[1]!.where.id).toEqual({ gt: "pb-0499" });
    for (const query of dispatchQueries) {
      expect(query.cursor).toBeUndefined();
      expect(query.skip).toBeUndefined();
    }

    mocks.playbookFindMany.mockReset();
    mocks.playbookFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => cronPlaybook({ id: where.id, nextRunAt: null }));
    const triggerConfig = { expression: "0 3 * * *" };
    mocks.playbookFindMany.mockResolvedValueOnce(firstPage.map(({ id }) => ({ id, triggerConfig }))).mockResolvedValueOnce([{ id: "pb-0500", triggerConfig }]);
    await expect(initializeUnscheduledCronPlaybooks(now)).resolves.toBe(501);
    const initializeQueries = mocks.playbookFindMany.mock.calls.map((call) => call[0] as { where: { id?: unknown }; cursor?: unknown; skip?: unknown });
    expect(initializeQueries).toHaveLength(2);
    expect(initializeQueries[1]!.where.id).toEqual({ gt: "pb-0499" });
    expect(initializeQueries[1]!.cursor).toBeUndefined();
  });

  it("moves a deleted customer's due playbook to its next occurrence without running it", async () => {
    // Its webhook and notification steps kept running for the hidden customer.
    mocks.playbookFindUnique.mockResolvedValue(cronPlaybook());
    mocks.teamCount.mockResolvedValue(1);

    await expect(dispatchDueCronPlaybook({ playbookId: "pb-cron", dueAt, now })).resolves.toEqual({ dispatched: false, advanced: true });
    expect(mocks.teamCount).toHaveBeenCalledWith({ where: { id: "team-1", deletedAt: { not: null } } });
    expect(mocks.playbookUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { nextRunAt: new Date("2026-08-21T19:00:00.000Z") },
    }));
    expect(mocks.queuePlaybookRunWithClient).not.toHaveBeenCalled();
    expect(mocks.auditSystemAction).not.toHaveBeenCalled();
  });

  it("atomically advances a due Cron schedule and queues one occurrence", async () => {
    mocks.playbookFindUnique.mockResolvedValue(cronPlaybook());

    const result = await dispatchDueCronPlaybook({ playbookId: "pb-cron", dueAt, now });

    expect(result).toEqual({ dispatched: true, advanced: true });
    expect(mocks.playbookUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "pb-cron", nextRunAt: dueAt }),
      data: {
        nextRunAt: new Date("2026-08-21T19:00:00.000Z"),
        lastTriggeredAt: now,
      },
    }));
    expect(mocks.queuePlaybookRunWithClient).toHaveBeenCalledWith(expect.objectContaining({
      triggerKey: "cron:0 3 * * *:2026-08-20T19:00:00.000Z",
      triggerContext: expect.objectContaining({
        type: "cron",
        scheduledFor: "2026-08-20T19:00:00.000Z",
        timeZone: "Asia/Shanghai",
      }),
    }));
    // The playbook's workspace must be stamped: the detail carries the
    // playbook name, and a teamId: null row is visible to every tenant.
    expect(mocks.auditSystemAction).toHaveBeenCalledWith(
      "playbook.trigger.cron",
      expect.objectContaining({ runId: "run-1" }),
      "INFO",
      "team-1",
    );
  });

  it("does not queue a Cron run after a concurrent schedule change", async () => {
    mocks.playbookFindUnique.mockResolvedValue(cronPlaybook({ nextRunAt: new Date("2026-08-21T19:00:00.000Z") }));

    await expect(dispatchDueCronPlaybook({ playbookId: "pb-cron", dueAt, now })).resolves.toEqual({
      dispatched: false,
      advanced: false,
    });
    expect(mocks.queuePlaybookRunWithClient).not.toHaveBeenCalled();
  });

  it("leaves a concurrent import with the same due time for the next sweep", async () => {
    const before = cronPlaybook({ triggerConfig: { expression: "* * * * *" } });
    const imported = { ...before, updatedAt: now, triggerConfig: { expression: "0 * * * *" }, steps: [{ name: "Imported step" }] };
    mocks.playbookFindUnique.mockResolvedValueOnce(before).mockResolvedValueOnce(imported);
    mocks.playbookUpdateMany.mockImplementation(({ where }) => ({
      count: where.nextRunAt === imported.nextRunAt && (!where.updatedAt || where.updatedAt === imported.updatedAt) ? 1 : 0,
    }));

    const dispatch = () => dispatchDueCronPlaybook({ playbookId: before.id, dueAt, now });
    await expect(dispatch()).resolves.toEqual({ dispatched: false, advanced: false });
    expect(mocks.queuePlaybookRunWithClient).not.toHaveBeenCalled();
    expect(mocks.auditSystemAction).not.toHaveBeenCalled();

    await expect(dispatch()).resolves.toEqual({ dispatched: true, advanced: true });
    expect(mocks.playbookUpdateMany).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ updatedAt: imported.updatedAt, nextRunAt: dueAt }),
      data: { nextRunAt: new Date(dueAt.getTime() + 3_600_000), lastTriggeredAt: now },
    });
    expect(mocks.queuePlaybookRunWithClient).toHaveBeenCalledWith(expect.objectContaining({ playbook: expect.objectContaining({ steps: imported.steps }) }));
  });

  it("fires a metric Playbook only on the threshold edge and resets after recovery", async () => {
    let persistedState: unknown = null;
    mocks.playbookFindMany.mockResolvedValue([{ id: "pb-metric", teamId: "team-1" }]);
    mocks.serverFindMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);
    mocks.playbookFindUnique.mockImplementation(() => metricPlaybook(persistedState));
    mocks.playbookUpdate.mockImplementation(async ({ data }: { data: { metricMatchState?: unknown } }) => {
      if (data.metricMatchState !== undefined) persistedState = data.metricMatchState;
      return metricPlaybook(persistedState);
    });

    const high: ServerHealth[] = [{
      serverId: "srv-1",
      serverName: "Node 1",
      host: "10.0.0.1",
      enabled: true,
      status: "warning" as const,
      cpu: 91,
      lastCheck: "2026-08-20T19:00:00.000Z",
    }];
    const normal: ServerHealth[] = [{
      serverId: "srv-1",
      serverName: "Node 1",
      host: "10.0.0.1",
      enabled: true,
      status: "healthy",
      cpu: 45,
      lastCheck: "2026-08-20T19:05:00.000Z",
    }];
    const highAgain: ServerHealth[] = [{
      serverId: "srv-1",
      serverName: "Node 1",
      host: "10.0.0.1",
      enabled: true,
      status: "warning",
      cpu: 91,
      lastCheck: "2026-08-20T19:10:00.000Z",
    }];

    await expect(dispatchMetricPlaybooksForHealthOverview(high, now)).resolves.toEqual({ dispatched: 1, evaluated: 1 });
    await expect(dispatchMetricPlaybooksForHealthOverview(high, new Date("2026-08-20T19:01:00.000Z"))).resolves.toEqual({ dispatched: 0, evaluated: 1 });
    await expect(dispatchMetricPlaybooksForHealthOverview(normal, new Date("2026-08-20T19:05:10.000Z"))).resolves.toEqual({ dispatched: 0, evaluated: 1 });
    await expect(dispatchMetricPlaybooksForHealthOverview(highAgain, new Date("2026-08-20T19:10:10.000Z"))).resolves.toEqual({ dispatched: 1, evaluated: 1 });

    expect(mocks.queuePlaybookRunWithClient).toHaveBeenCalledTimes(2);
    expect(mocks.queuePlaybookRunWithClient).toHaveBeenLastCalledWith(expect.objectContaining({
      triggerContext: expect.objectContaining({
        type: "metric",
        readings: [{ serverId: "srv-1", value: 91, sampleAt: "2026-08-20T19:10:00.000Z" }],
      }),
    }));
  });
});
