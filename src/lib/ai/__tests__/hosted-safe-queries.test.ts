import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tests for `executeServerlessQuery` — the AI assistant's read-only tool surface
 * (search_knowledge / list_servers / list_backups / query_traffic /
 * list_scheduled_tasks / list_command_templates).
 *
 * These are the queries an LLM can invoke on the user's behalf, so the property
 * that matters is that the caller's team scope reaches every one of them. Two
 * traps live in this file specifically:
 *
 * 1. A **null scope must not degrade to "no filter"**. The module handles this by
 *    substituting `{ teamId: null }` for the server queries — quarantined legacy
 *    rows rather than everything — and `search_knowledge` searches nothing.
 * 2. `list_servers` selects `host`/`username`, which is exactly the material a
 *    cross-tenant leak here would hand to the model (and thus to the user's chat
 *    transcript), so its filter gets its own cases.
 *
 * `team-scope` is kept real so the emitted filters are the production ones, and
 * the last case pins that an unknown actionType returns `null` — that is the
 * signal `hosted-service` uses to fall through to the SSH execution path, so
 * returning an error object instead would silently disable every SSH action.
 */
const mocks = vi.hoisted(() => ({
  serverFindMany: vi.fn(),
  backupFindMany: vi.fn(),
  trafficAggregate: vi.fn(),
  trafficFindFirst: vi.fn(),
  searchKnowledge: vi.fn(),
  listScheduledTasks: vi.fn(),
  getScheduledTask: vi.fn(),
  toggleScheduledTask: vi.fn(),
  listTemplates: vi.fn(),
  queryTemplates: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: mocks.queryTemplates,
    server: { findMany: mocks.serverFindMany },
    backupRecord: { findMany: mocks.backupFindMany },
    trafficSnapshot: { groupBy: mocks.trafficAggregate, findFirst: mocks.trafficFindFirst },
  },
}));
vi.mock("../knowledge", () => ({ searchKnowledge: mocks.searchKnowledge }));
vi.mock("@/lib/scheduled-task/service", () => ({
  listScheduledTasks: mocks.listScheduledTasks,
  getScheduledTask: mocks.getScheduledTask,
  toggleScheduledTask: mocks.toggleScheduledTask,
}));
vi.mock("@/lib/command-template/service", () => ({ listTemplates: mocks.listTemplates, seedBuiltinTemplates: vi.fn() }));

import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { executeServerlessQuery } from "../hosted-safe-queries";

type Scope = { userId: string; roles: never; currentTeamId: string | null };

const operator: Scope = { userId: "u_1", roles: ["operator"] as never, currentTeamId: "team_1" };
const admin: Scope = { userId: "admin", roles: ["admin"] as never, currentTeamId: null };

function call(actionType: string, params: Record<string, unknown> = {}, scope: Scope | null = operator) {
  return executeServerlessQuery({ actionType, params }, scope);
}

describe("executeServerlessQuery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const m of Object.values(mocks)) m.mockReset();
    mocks.serverFindMany.mockResolvedValue([]);
    mocks.backupFindMany.mockResolvedValue([]);
    mocks.trafficAggregate.mockResolvedValue([]);
    mocks.trafficFindFirst.mockResolvedValue(null);
    mocks.searchKnowledge.mockResolvedValue([]);
    mocks.listScheduledTasks.mockResolvedValue([]);
    mocks.queryTemplates.mockResolvedValue([]);
  });

  it("returns null for an unknown actionType so the SSH path still runs", async () => {
    await expect(call("restart_service")).resolves.toBeNull();
  });

  describe("list_servers", () => {
    it("scopes to the caller's team", async () => {
      await call("list_servers");
      expect(mocks.serverFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ AND: expect.arrayContaining([{ teamId: "team_1" }]) }) }),
      );
    });

    it("quarantines legacy rows instead of listing everything for a null scope", async () => {
      // The dangerous alternative is `where: {}` — every tenant's host and
      // SSH username handed straight to the model.
      await call("list_servers", {}, null);
      expect(mocks.serverFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { teamId: null } }),
      );
    });

    it("lists the live fleet for a platform manager", async () => {
      await call("list_servers", {}, admin);
      expect(mocks.serverFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { team: { isNot: { deletedAt: { not: null } } } } }));
    });

    it("never selects credentials, only connection metadata", async () => {
      await call("list_servers");
      const select = mocks.serverFindMany.mock.calls[0]![0].select as Record<string, boolean>;
      // The OS and management mode tell the model which tools a server supports (Windows is Agent-only).
      expect(Object.keys(select).sort()).toEqual(["enabled", "host", "id", "managementMode", "name", "operatingSystem", "port", "username"]);
    });

    it("bounds the result set", async () => {
      await call("list_servers");
      expect(mocks.serverFindMany.mock.calls[0]![0].take).toBe(500);
    });
  });

  describe("list_backups", () => {
    it("limits customer backups to the active team", async () => {
      await call("list_backups");
      expect(mocks.backupFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ teamId: "team_1", team: { deletedAt: null } }),
        }),
      );
    });

    it("returns only platform backups without a scope", async () => {
      await call("list_backups", {}, null);
      const where = mocks.backupFindMany.mock.calls[0]![0].where as Record<string, unknown>;
      expect(where).toEqual({ teamId: null });
    });

    it("uppercases the type and status filters the model supplies", async () => {
      await call("list_backups", { type: " database ", status: "failed" });
      expect(mocks.backupFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ type: "DATABASE", status: "FAILED" }),
        }),
      );
    });

    it("tells the model why a backup failed as a sentence", async () => {
      mocks.backupFindMany.mockResolvedValue([{ id: "b1", createdAt: new Date(), errorMessage: encodeStructuredMessage({ code: "backend.stored.backupTimeout", params: { minutes: 120 } }) }]);
      expect(await call("list_backups")).toMatchObject({ data: { backups: [{ errorMessage: expect.stringMatching(/^备份在 120 分钟内没有完成/) }] } });
    });

    it("omits a blank filter rather than matching an empty string", async () => {
      await call("list_backups", { type: "   " });
      const where = mocks.backupFindMany.mock.calls[0]![0].where as Record<string, unknown>;
      expect(where).not.toHaveProperty("type");
    });

    it("serialises dates and preserves a null fileSize", async () => {
      mocks.backupFindMany.mockResolvedValue([
        {
          id: "b1",
          type: "DATABASE",
          status: "COMPLETED",
          note: null,
          fileSize: null,
          createdAt: new Date("2026-08-31T00:00:00.000Z"),
          completedAt: null,
          errorMessage: null,
        },
      ]);
      const res = await call("list_backups");
      expect(res).toMatchObject({
        success: true,
        data: {
          count: 1,
          backups: [expect.objectContaining({ createdAt: "2026-08-31T00:00:00.000Z", completedAt: null, fileSize: null })],
        },
      });
    });
  });

  describe("search_knowledge", () => {
    it("forwards the session so the knowledge query stays team-filtered", async () => {
      await call("search_knowledge", { query: "nginx" });
      expect(mocks.searchKnowledge).toHaveBeenCalledWith(
        expect.objectContaining({ query: "nginx", session: operator }),
      );
    });

    it("searches nothing without a scope to filter by", async () => {
      expect(await call("search_knowledge", { query: "nginx" }, null)).toMatchObject({ success: false, data: null });
      expect(mocks.searchKnowledge).not.toHaveBeenCalled();
    });

    it("coerces a string limit and falls back to 5 for a non-numeric one", async () => {
      await call("search_knowledge", { query: "q", limit: "12" });
      expect(mocks.searchKnowledge.mock.calls[0]![0].limit).toBe(8);
      await call("search_knowledge", { query: "q", limit: "abc" });
      expect(mocks.searchKnowledge.mock.calls[1]![0].limit).toBe(5);
    });

    it("truncates each excerpt so one document cannot flood the model context", async () => {
      mocks.searchKnowledge.mockResolvedValue([
        { knowledgeBaseName: "kb", documentTitle: "d", chunkIndex: 0, score: 1, content: "x".repeat(5000) },
      ]);
      const res = (await call("search_knowledge", { query: "q" })) as { data: { hits: Array<{ excerpt: string }> } };
      expect(res.data.hits[0]!.excerpt).toHaveLength(1200);
    });
  });

  describe("query_traffic", () => {
    it.each([["today", "2026-08-02T16:00:00Z"], ["24h", "2026-08-02T04:00:00Z"]])("starts %s at the requested boundary", async (period, start) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const now = new Date("2026-08-03T04:00:00Z");
        vi.setSystemTime(now);
        await call("query_traffic", { period });
        expect(mocks.trafficAggregate.mock.calls[0]![0].where.sampledAt).toEqual({ gte: new Date(start), lte: now });
      } finally { vi.useRealTimers(); }
    });

    it("restricts snapshots to servers visible under the strict server filter", async () => {
      await call("query_traffic");
      // The same filter for the average and for the latest sample.
      for (const query of [mocks.trafficAggregate, mocks.trafficFindFirst]) {
        expect(query.mock.calls[0]![0].where).toMatchObject({ server: { AND: expect.arrayContaining([{ teamId: "team_1" }]) } });
        expect(JSON.stringify(query.mock.calls[0]![0].where)).toContain("canRead");
      }
    });

    it("returns no Hub rows when a customer has no visible servers", async () => {
      await call("query_traffic");
      for (const query of [mocks.trafficAggregate, mocks.trafficFindFirst]) {
        expect(query.mock.calls[0]![0].where).toHaveProperty("server");
        expect(query.mock.calls[0]![0].where).not.toHaveProperty("OR");
      }
    });

    it("averages every sample of the period, not the newest two thousand, and reports the latest one", async () => {
      // The newest 2,000 rows were read and averaged in memory: a fleet that writes that many in an hour
      // answered "30d" with the last hour. The database averages the period.
      mocks.serverFindMany.mockResolvedValue([{ id: "srv_1" }]);
      mocks.trafficAggregate.mockResolvedValue([{ serverId: "srv_1", _sum: { rxRateBps: 200.4 * 86_400, txRateBps: 199.6 * 86_400 }, _count: { _all: 86_400 } }]);
      mocks.trafficFindFirst.mockResolvedValue({ source: "agent", serverId: "srv_1", iface: "eth0", rxRateBps: 300, txRateBps: 100, sampledAt: new Date("2026-08-31T12:00:00.000Z") });
      const res = (await call("query_traffic", { period: "30d" })) as { data: { averageRxBps: number; averageTxBps: number; sampleCount: number; latest: { sampledAt: string } } };
      expect(res.data.sampleCount).toBe(86_400);
      expect(res.data.averageRxBps).toBe(200);
      expect(res.data.averageTxBps).toBe(200);
      expect(res.data.latest.sampledAt).toBe("2026-08-31T12:00:00.000Z");
      const aggregate = mocks.trafficAggregate.mock.calls[0]![0] as { where: { sampledAt: { gte: Date } }; take?: number };
      expect(aggregate.take).toBeUndefined();
      expect(Date.now() - aggregate.where.sampledAt.gte.getTime()).toBeGreaterThan(29 * 24 * 3600_000);
      expect(mocks.trafficFindFirst.mock.calls[0]![0].orderBy).toEqual({ sampledAt: "desc" });
    });

    it("reports zero rather than NaN when the period has no rate to average", async () => {
      mocks.serverFindMany.mockResolvedValue([{ id: "srv_1" }]);
      const res = (await call("query_traffic")) as { data: { averageRxBps: number; averageTxBps: number } };
      expect(res.data.averageRxBps).toBe(0);
      expect(res.data.averageTxBps).toBe(0);
    });

    it.each([
      ["7d", "7d"],
      ["week", "7d"],
      ["30days", "30d"],
      ["month", "30d"],
      ["today", "today"],
      ["nonsense", "today"],
      [undefined, "today"],
    ])("normalises period %s to %s", async (input, expected) => {
      mocks.serverFindMany.mockResolvedValue([]);
      const params = input === undefined ? {} : { period: input };
      const res = (await call("query_traffic", params)) as { data: { period: string } };
      expect(res.data.period).toBe(expected);
    });

    it("returns a note instead of a bare zero when no samples exist", async () => {
      mocks.serverFindMany.mockResolvedValue([]);
      const res = (await call("query_traffic")) as { data: { note?: string } };
      expect(res.data.note).toBeTruthy();
    });
  });

  describe("list_scheduled_tasks and list_command_templates", () => {
    it("passes the scope to the scheduled-task service", async () => {
      await call("list_scheduled_tasks");
      expect(mocks.listScheduledTasks).toHaveBeenCalledWith(50, operator);
    });

    it("lists nothing without a scope instead of querying every customer", async () => {
      const res = (await call("list_scheduled_tasks", {}, null)) as { success: boolean; error?: string };
      expect(res.success).toBe(false);
      expect(res.error).toBeTruthy();
      expect(mocks.listScheduledTasks).not.toHaveBeenCalled();
    });

    it("truncates a long lastResult", async () => {
      mocks.listScheduledTasks.mockResolvedValue([
        // The operator can read the last result of their own schedule.
        { id: "t1", name: "n", cronExpression: "* * * * *", status: "ACTIVE", nextRunAt: null, lastRunAt: null, lastResult: "e".repeat(500), createdById: operator.userId },
      ]);
      const res = (await call("list_scheduled_tasks")) as { data: { tasks: Array<{ lastResult: string }> } };
      expect(res.data.tasks[0]!.lastResult).toHaveLength(200);
    });

    it("passes the scope to the template service and filters in the scoped database query before LIMIT", async () => {
      mocks.queryTemplates.mockResolvedValue([
        { id: "c1", name: "restart nginx", description: null, command: "systemctl restart nginx", rollbackCommand: null, variables: [], tags: ["web"], isBuiltin: true },
        { id: "c2", name: "disk usage", description: null, command: "df -h", rollbackCommand: null, variables: [], tags: [], isBuiltin: true },
      ]);
      await call("list_command_templates");
      expect(mocks.queryTemplates.mock.calls[0]?.[1].text).toContain('owner."deletedAt" IS NOT NULL');
      mocks.queryTemplates.mockResolvedValue([{ id: "c1" }]);
      const res = (await call("list_command_templates", { query: "NGINX" })) as { data: { count: number } };
      expect(res.data.count).toBe(1);
    });

    it("matches the query against tags as well as the name", async () => {
      mocks.queryTemplates.mockResolvedValue([
        { id: "c1", name: "restart", description: null, command: "x", rollbackCommand: null, variables: [], tags: ["web"], isBuiltin: true },
      ]);
      const res = (await call("list_command_templates", { query: "web" })) as { data: { count: number } };
      expect(res.data.count).toBe(1);
    });
  });

  it("never pauses or resumes a task itself: that is a confirmed card", async () => {
    for (const action of ["pause", "resume"]) {
      expect(await call("manage_cron", { action, taskId: "t1" })).toBeNull();
      expect(mocks.toggleScheduledTask).not.toHaveBeenCalled();
    }
  });
});
