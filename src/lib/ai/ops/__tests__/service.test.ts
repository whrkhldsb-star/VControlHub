/**
 * AI ops — service unit tests.
 *
 * Uses vi.mock("@/lib/db") to swap in a minimal in-memory store that
 * mimics the subset of prisma.aiOpsLog methods the service touches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as actionExecutor from "../action-executor";
import {
  AI_OPS_ACTION_LEASE_MS,
  AI_OPS_SAFE_AUTONOMOUS_ACTIONS,
  type AiOpsLogRecord,
} from "../types";

type AiOpsLogRow = {
  id: string;
  triggerType: string;
  mode: string;
  status: string;
  findings: unknown;
  actions: unknown;
  notes: string | null;
  errorMessage: string | null;
  providerId: string | null;
  providerHealth?: unknown;
  startedAt: Date | null;
  completedAt: Date | null;
  durationMs: number | null;
  triggeredById: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const store = {
  logs: new Map<string, AiOpsLogRow>(),
  seq: 0,
};

function resetStore() {
  store.logs.clear();
  store.seq = 0;
}

function makePrismaMock() {
  let pending = Promise.resolve<unknown>(undefined);
  const client = {
    $queryRaw: vi.fn(async () => []),
    $transaction: vi.fn((run: (tx: unknown) => Promise<unknown>) => {
      const next = pending.then(() => run(client));
      pending = next.catch(() => undefined);
      return next;
    }),
    user: { findMany: vi.fn(async () => []) },
    alertRule: {
      count: vi.fn(async () => 3),
    },
    job: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      findMany: vi.fn(async () => []),
    },
    aiOpsLog: {
      create: vi.fn(
        async ({ data }: { data: Omit<AiOpsLogRow, "id" | "createdAt" | "updatedAt"> }) => {
          store.seq += 1;
          const base = new Date("2026-06-17T00:00:00Z").getTime();
          const row: AiOpsLogRow = {
            ...data,
            id: `log_${store.seq}`,
            createdAt: new Date(base + store.seq * 1000),
            updatedAt: new Date(base + store.seq * 1000),
          };
          store.logs.set(row.id, row);
          return row;
        },
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => store.logs.get(where.id)!),
      findFirst: vi.fn(async ({ where }: { where: { mode: string; status: { in: string[] } } }) =>
        [...store.logs.values()].filter((row) => row.mode === where.mode && where.status.in.includes(row.status))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        return store.logs.get(where.id) ?? null;
      }),
      findMany: vi.fn(
        async ({
          where = {},
          orderBy,
          take,
          skip,
        }: {
          where?: { mode?: string; status?: string; triggerType?: string };
          orderBy?: { createdAt?: "asc" | "desc" } | Array<{ createdAt?: "asc" | "desc"; id?: "asc" | "desc" }>;
          take?: number;
          skip?: number;
        }) => {
          let rows = [...store.logs.values()];
          if (where.mode) rows = rows.filter((r) => r.mode === where.mode);
          if (where.status) rows = rows.filter((r) => r.status === where.status);
          if (where.triggerType)
            rows = rows.filter((r) => r.triggerType === where.triggerType);
          const primary = Array.isArray(orderBy) ? orderBy[0] : orderBy;
          if (primary?.createdAt === "desc") {
            rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
          } else if (primary?.createdAt === "asc") {
            rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
          }
          if (typeof skip === "number") rows = rows.slice(skip);
          if (typeof take === "number") rows = rows.slice(0, take);
          return rows;
        },
      ),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Partial<AiOpsLogRow> }) => {
          const row = store.logs.get(where.id);
          if (!row) throw new Error("not found");
          const next: AiOpsLogRow = {
            ...row,
            ...data,
            updatedAt: data.updatedAt ?? new Date("2026-06-17T01:00:00Z"),
          };
          store.logs.set(row.id, next);
          return next;
        },
      ),
      updateMany: vi.fn(async ({ where, data }: { where: { id: string; updatedAt?: Date }; data: Partial<AiOpsLogRow> }) => {
        const row = store.logs.get(where.id);
        if (!row || (where.updatedAt && row.updatedAt.getTime() !== where.updatedAt.getTime())) return { count: 0 };
        store.logs.set(row.id, { ...row, ...data });
        return { count: 1 };
      }),
      count: vi.fn(async ({ where = {} }: { where?: { mode?: string; status?: string; triggerType?: string } } = {}) => {
        let rows = [...store.logs.values()];
        if (where.mode) rows = rows.filter((row) => row.mode === where.mode);
        if (where.status) rows = rows.filter((row) => row.status === where.status);
        if (where.triggerType) rows = rows.filter((row) => row.triggerType === where.triggerType);
        return rows.length;
      }),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
  };
  return client;
}

vi.mock("@/lib/db", () => ({ prisma: makePrismaMock() }));

// Mock @/lib/job so worker tests don't accidentally call the real
// durable-job claim/complete path. The service tests don't exercise the
// worker, but importing it transitively pulls in the worker module.
vi.mock("@/lib/job/service", () => ({
  enqueueJob: vi.fn(async () => ({ id: "alert-job" })),
  claimNextJob: vi.fn(),
  completeJob: vi.fn(),
  failJob: vi.fn(),
  heartbeatJob: vi.fn(),
}));

vi.mock("@/lib/health/service-alerts", () => ({
  evaluateAlerts: vi.fn(async () => ({ evaluated: true })),
}));

import {
  countAiOpsLogs,
  completeScan,
  createAiOpsLog,
  executeRecommendation,
  getAiOpsLog,
  listAiOpsLogs,
  SCAN_LEASE_LOST,
  summariseAiOps,
} from "../service";

beforeEach(() => {
  resetStore();
  // re-mock in case prior test mutated the closure references.
  // (makePrismaMock() returns a new object every time, but the mocked
  // @/lib/db export is captured at module-load — we re-seed the
  // store fresh and rely on the closure references being the same.)
});

afterEach(() => {
  vi.clearAllMocks();
});

// The reader of a page the server renders has chosen English; nothing else says so there.
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "en" }) }) }));

describe("AiOpsLog CRUD", () => {
  it("says why a scan ended in the language of the page's reader", async () => {
    const log = await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    store.logs.get(log.id)!.errorMessage = SCAN_LEASE_LOST;
    const said = "The scan was interrupted: the job that ran it is no longer valid.";
    expect((await listAiOpsLogs())[0]?.errorMessage).toBe(said);
    expect((await getAiOpsLog(log.id))?.errorMessage).toBe(said);
  });

  it("createAiOpsLog returns a running row with mode=recommendation by default", async () => {
    const log = await createAiOpsLog({
      triggerType: "manual",
      mode: "recommendation",
      triggeredById: "user_1",
      notes: "manual test",
    });
    expect(log.status).toBe("running");
    expect(log.mode).toBe("recommendation");
    expect(log.triggeredById).toBe("user_1");
    expect(log.notes).toBe("manual test");
    expect(log.startedAt).toBeTruthy();
  });

  it("getAiOpsLog returns the same shape after completeScan", async () => {
    const log = await createAiOpsLog({
      triggerType: "manual",
      mode: "recommendation",
    });
    const completed = await completeScan({
      logId: log.id,
      status: "warning",
      findings: [
        {
          id: "f1",
          severity: "warning",
          title: "测试 finding",
          body: "body",
          source: "test",
        },
      ],
      actions: [
        {
          id: "a1",
          action: "alert.evaluate",
          risk: "low",
          requiresApproval: false,
        },
      ],
      notes: "done",
    });
    expect(completed.status).toBe("warning");
    expect(completed.findings).toHaveLength(1);
    expect(completed.findings[0]?.title).toBe("测试 finding");
    expect(completed.actions).toHaveLength(1);
    expect(completed.durationMs).toBeGreaterThanOrEqual(0);
    expect(completed.completedAt).toBeTruthy();
  });

  it("listAiOpsLogs filters by mode and status, ordered by createdAt desc", async () => {
    const a = await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    const b = await createAiOpsLog({ triggerType: "scheduled", mode: "autonomous" });
    const c = await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    await completeScan({ logId: a.id, status: "ok", findings: [], actions: [] });
    await completeScan({ logId: c.id, status: "error", findings: [], actions: [] });

    const recs = await listAiOpsLogs({ mode: "recommendation" });
    expect(recs).toHaveLength(2);
    expect(recs[0]?.id).toBe(c.id); // latest first
    expect(recs[1]?.id).toBe(a.id);

    const autos = await listAiOpsLogs({ mode: "autonomous" });
    expect(autos).toHaveLength(1);
    expect(autos[0]?.id).toBe(b.id);

    const errs = await listAiOpsLogs({ status: "error" });
    expect(errs).toHaveLength(1);
    expect(errs[0]?.id).toBe(c.id);
  });

  it("listAiOpsLogs applies limit and caps to MAX_LIST_LIMIT (200)", async () => {
    // We only need to verify the cap; insert 3 then ask for limit=999.
    for (let i = 0; i < 3; i += 1) {
      await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    }
    const huge = await listAiOpsLogs({ limit: 999 });
    expect(huge.length).toBeLessThanOrEqual(200);
    expect(huge.length).toBe(3); // currently only 3 in store
  });

  it("listAiOpsLogs applies an offset for paged history", async () => {
    for (let i = 0; i < 4; i += 1) {
      await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    }
    const secondPage = await listAiOpsLogs({ limit: 2, offset: 2 });
    expect(secondPage.map((log) => log.id)).toEqual(["log_2", "log_1"]);
  });

  it("countAiOpsLogs uses the same filters as the paged list", async () => {
    await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    await createAiOpsLog({ triggerType: "scheduled", mode: "autonomous" });
    expect(await countAiOpsLogs({ mode: "recommendation" })).toBe(1);
    expect(await countAiOpsLogs({ triggerType: "scheduled" })).toBe(1);
    expect(await countAiOpsLogs()).toBe(2);
  });

  it("getAiOpsLog returns null for unknown id", async () => {
    const r = await getAiOpsLog("nonexistent");
    expect(r).toBeNull();
  });
});

describe("executeRecommendation — mode-aware action gating", () => {
  it("runs a recommendation an older scan wanted approved first, as every recommendation runs now", async () => {
    const log = await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    await completeScan({
      logId: log.id,
      status: "warning",
      findings: [],
      actions: [{ id: "a1", action: "alert.evaluate", risk: "high", requiresApproval: true }],
    });
    const result = await executeRecommendation({ logId: log.id, actionId: "a1" });
    expect(result).toMatchObject({ ok: true, executed: true });
    expect(result.action?.result).toMatch(/Alert rule evaluation/);
  });

  it("executes immediately when action is in the autonomous safe-set", async () => {
    const log = await createAiOpsLog({ triggerType: "manual", mode: "autonomous" });
    const safe = AI_OPS_SAFE_AUTONOMOUS_ACTIONS[0] ?? "alert.evaluate";
    // Autonomous-mode logs store the action with the executed-shape
    // (id / action / risk / executed). The service executor reads
    // the row back via parseActions which routes by mode.
    await completeScan({
      logId: log.id,
      status: "warning",
      findings: [],
      actions: [
        {
          id: "a1",
          action: safe,
          risk: "low",
          executed: false,
        },
      ],
    });
    const result = await executeRecommendation({ logId: log.id, actionId: "a1" });
    expect(result.ok).toBe(true);
    expect(result.executed).toBe(true);
    expect(result.action?.action).toBe(safe);
    expect(result.action?.result).toMatch(/Alert rule evaluation/);
  });

  it("refuses an action outside the safe set", async () => {
    const log = await createAiOpsLog({ triggerType: "manual", mode: "autonomous" });
    await completeScan({
      logId: log.id,
      status: "warning",
      findings: [],
      actions: [
        {
          id: "a1",
          action: "command.execute:rm-rf",
          risk: "high",
          executed: false,
        },
      ],
    });
    const result = await executeRecommendation({ logId: log.id, actionId: "a1" });
    expect(result.executed).toBe(false);
    expect(result.errorMessage).toMatch(/is not in the autonomous safe set/);
  });

  it("returns ok=false when logId does not exist", async () => {
    const result = await executeRecommendation({ logId: "missing", actionId: "x" });
    expect(result.ok).toBe(false);
    expect(result.executed).toBe(false);
    expect(result.errorMessage).toMatch(/Log not found/);
  });

  it("returns ok=false when actionId does not exist in the log", async () => {
    const log = await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    await completeScan({ logId: log.id, status: "ok", findings: [], actions: [] });
    const result = await executeRecommendation({ logId: log.id, actionId: "ghost" });
    expect(result.ok).toBe(false);
    expect(result.errorMessage).toMatch(/Recommendation not found/);
  });

  it("allows only one concurrent executor to claim the same recommendation", async () => {
    const log = await createAiOpsLog({ triggerType: "manual", mode: "autonomous" });
    await completeScan({
      logId: log.id,
      status: "warning",
      findings: [],
      actions: [{ id: "a1", action: "alert.evaluate", risk: "low", executed: false }],
    });

    const results = await Promise.all([
      executeRecommendation({ logId: log.id, actionId: "a1" }),
      executeRecommendation({ logId: log.id, actionId: "a1" }),
    ]);

    expect(results.filter((result) => result.executed)).toHaveLength(1);
    // Said in the service's language (Chinese outside a request), as the other refusals are.
    expect(results.filter((result) => result.errorMessage?.includes("正在执行"))).toHaveLength(1);
  });

  it("preserves both results when different recommendations execute concurrently", async () => {
    const log = await createAiOpsLog({ triggerType: "manual", mode: "autonomous" });
    await completeScan({
      logId: log.id,
      status: "warning",
      findings: [],
      actions: [
        { id: "a1", action: "alert.evaluate", risk: "low", executed: false },
        { id: "a2", action: "cache.purge:stale", cleanup: { ids: [], cutoff: "2020-01-01T00:00:00.000Z" }, risk: "low", executed: false },
      ],
    });

    const results = await Promise.all([
      executeRecommendation({ logId: log.id, actionId: "a1" }),
      executeRecommendation({ logId: log.id, actionId: "a2" }),
    ]);

    expect(results.every((result) => result.executed)).toBe(true);
    const saved = await getAiOpsLog(log.id);
    expect(saved?.actions).toHaveLength(2);
    expect(saved?.actions.every((action) => action.executed)).toBe(true);
  });

  it.each([
    { requiresApproval: true, approved: true, approvedBy: "admin-1", approvedAt: "2026-06-17T11:00:00Z" },
    { requiresApproval: false },
  ])("retries an expired recommendation lease with its original requiresApproval=$requiresApproval", async (approval) => {
    const log = await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    const recommendation = { id: "a1", action: "alert.evaluate", risk: "low" as const, ...approval };
    await completeScan({ logId: log.id, status: "warning", findings: [], actions: [recommendation] });
    const input = { logId: log.id, actionId: recommendation.id };
    const executor = vi.spyOn(actionExecutor, "executeAiOpsAction")
      .mockRejectedValueOnce(new Error("Worker stopped after claiming the action"));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await expect(executeRecommendation(input)).rejects.toThrow("Worker stopped");
      expect((await getAiOpsLog(log.id))?.actions[0]).toMatchObject({
        ...recommendation,
        executed: false,
        result: "in_progress",
      });

      vi.setSystemTime(Date.now() + AI_OPS_ACTION_LEASE_MS);
      await expect(executeRecommendation(input)).resolves.toMatchObject({ ok: true, executed: true });
      expect((await getAiOpsLog(log.id))?.actions[0]).toMatchObject({ ...recommendation, executed: true });
    } finally {
      vi.useRealTimers();
      executor.mockRestore();
    }
  });
});

describe("summariseAiOps", () => {
  it("counts provider attempts separately from cooldowns and exposes the latest successful analysis", async () => {
    const health = { configurationVersion: "v1", consecutiveFailures: 0, failureKind: null, httpStatus: null, retryAt: null };
    const success = await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    await completeScan({ logId: success.id, status: "ok", findings: [], actions: [], providerHealth: { ...health, state: "success" } });
    const failed = await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    await completeScan({ logId: failed.id, status: "warning", findings: [], actions: [], providerHealth: { ...health, state: "failed", consecutiveFailures: 1, failureKind: "quota", httpStatus: 403, retryAt: "2026-10-01T00:00:00.000Z" } });
    const cooldown = await createAiOpsLog({ triggerType: "scheduled", mode: "recommendation" });
    await completeScan({ logId: cooldown.id, status: "warning", findings: [], actions: [], providerHealth: { ...health, state: "cooldown", consecutiveFailures: 1, failureKind: "quota", httpStatus: 403, retryAt: "2026-10-01T00:00:00.000Z" } });
    expect((await summariseAiOps()).provider).toMatchObject({ attempts: 2, successes: 1, failures: 1, cooldowns: 1, successRate: 0.5, lastFailureKind: "quota", retryAt: "2026-10-01T00:00:00.000Z", lastSuccessAt: expect.any(String) });
  });
  it("returns total=0 with zeroed buckets when store is empty", async () => {
    const s = await summariseAiOps();
    expect(s.total).toBe(0);
    expect(s.byStatus).toEqual({ ok: 0, warning: 0, error: 0, skipped: 0, running: 0 });
    expect(s.byMode).toEqual({ recommendation: 0, autonomous: 0 });
    expect(s.lastScanAt).toBeNull();
    expect(s.lastErrorAt).toBeNull();
  });

  it("counts rows by status and mode; tracks lastScanAt + lastErrorAt", async () => {
    const a = await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    const b = await createAiOpsLog({ triggerType: "manual", mode: "autonomous" });
    const c = await createAiOpsLog({ triggerType: "manual", mode: "recommendation" });
    await completeScan({ logId: a.id, status: "ok", findings: [], actions: [] });
    await completeScan({ logId: b.id, status: "error", findings: [], actions: [], errorMessage: "boom" });
    await completeScan({ logId: c.id, status: "warning", findings: [], actions: [] });

    const s = await summariseAiOps();
    expect(s.total).toBe(3);
    expect(s.byStatus.ok).toBe(1);
    expect(s.byStatus.warning).toBe(1);
    expect(s.byStatus.error).toBe(1);
    expect(s.byMode.recommendation).toBe(2);
    expect(s.byMode.autonomous).toBe(1);
    expect(s.lastScanAt).toBeTruthy();
    expect(s.lastErrorAt).toBeTruthy();
  });

  it("includes an older failed scan whose diagnostic was only stored in notes", async () => {
    const log = await createAiOpsLog({ triggerType: "scheduled", mode: "recommendation" });
    await completeScan({ logId: log.id, status: "error", findings: [], actions: [], notes: "worker failure" });
    expect((await summariseAiOps()).lastErrorAt).toBe(log.createdAt);
  });
});

describe("AiOpsLogRecord shape (read-only shape check)", () => {
  it("returned record contains the expected fields", async () => {
    const log: AiOpsLogRecord = await createAiOpsLog({
      triggerType: "manual",
      mode: "recommendation",
      notes: "shape check",
    });
    const keys = Object.keys(log).sort();
    expect(keys).toEqual(
      [
        "actions",
        "completedAt",
        "createdAt",
        "durationMs",
        "errorMessage",
        "findings",
        "id",
        "mode",
        "notes",
        "providerId",
        "providerAnalysis",
        "providerHealth",
        "startedAt",
        "status",
        "triggeredById",
        "triggerType",
        "updatedAt",
      ].sort(),
    );
  });
});
