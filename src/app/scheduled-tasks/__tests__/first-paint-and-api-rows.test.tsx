import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The page paints the first tasks and GET /api/scheduled-tasks refreshes and continues the same list. Both are
 * run here over the same stored tasks: a row built in one place only comes out the same from both.
 */
const mocks = vi.hoisted(() => ({
  session: { current: null as unknown },
  listScheduledTasks: vi.fn(),
  listRecentScheduledTaskRuns: vi.fn(),
}));

vi.mock("@/lib/auth/page-guard", () => ({ requirePagePermission: vi.fn(async () => mocks.session.current) }));
vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: vi.fn(async () => ({ session: mocks.session.current })),
}));
vi.mock("@/lib/scheduled-task/task-queries", () => ({
  listScheduledTasks: mocks.listScheduledTasks,
  listRecentScheduledTaskRuns: mocks.listRecentScheduledTaskRuns,
  scheduledTargetSystems: vi.fn(async () => new Map()),
}));
// The route's other methods write through the service; nothing here calls them.
vi.mock("@/lib/scheduled-task/service", () => ({}));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: vi.fn() }));
vi.mock("@/lib/server/service", () => ({ listServerProfiles: vi.fn(async () => []) }));
vi.mock("@/lib/command-template/service", () => ({ listTemplates: vi.fn(async () => []) }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "vps-locale" ? { value: "en" } : undefined) }),
}));
vi.mock("../scheduled-task-list-client", () => ({ ScheduledTaskListClient: () => null }));

import { GET } from "@/app/api/scheduled-tasks/route";
import ScheduledTasksPage from "../page";

const reader = { userId: "u1", username: "alice", roles: [], permissions: ["command:read"], currentTeamId: "team_1", mustChangePassword: false };
const approver = { ...reader, permissions: ["command:read", "command:approve", "server:read"] };

const stored = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `Task ${id}`,
  cronExpression: "0 2 * * *",
  scheduleType: "CRON",
  runAt: null,
  command: "journalctl --vacuum-time=7d",
  reason: "free disk",
  plan: "1. vacuum",
  verificationCommand: "df -h",
  rollbackCommand: null,
  approvalRequired: true,
  source: "MANUAL",
  templateId: null,
  status: "ACTIVE",
  serverIds: ["srv_1"],
  targets: [{ id: "srv_1", name: "Server", host: "host.test", port: 22 }],
  createdById: "u1",
  teamId: "team_1",
  lastRunAt: new Date("2026-01-01T02:00:00Z"),
  nextRunAt: new Date("2026-01-02T02:00:00Z"),
  lastResult: "Completed command request cmd_9",
  runCount: 3,
  createdAt: new Date("2025-12-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T02:00:05Z"),
  // More than the list shows of an author: only the name may leave the server.
  creator: { id: "u1", email: "alice@example.test", username: "alice", displayName: "Alice" },
  ...over,
});

const run = (id: string) => ({
  id, commandRequestId: `cmd_${id}`, status: "COMPLETED", manual: false,
  creatorName: "Alice", triggeredBy: null,
  dispatchedAt: new Date("2026-01-01T02:00:00Z"), completedAt: new Date("2026-01-01T02:00:04Z"),
});

/** The rows of the first paint and of the first API page, for the session in `mocks.session`. */
async function bothPaths() {
  const page = await ScheduledTasksPage();
  const painted = page.props.children.props as { tasks: unknown[]; initialHasMore: boolean };
  const response = await GET(new Request("http://local/api/scheduled-tasks", { headers: { cookie: "vps-locale=en" } }));
  expect(response.status).toBe(200);
  return { painted, fetched: (await response.json()) as { tasks: Record<string, unknown>[]; hasMore: boolean } };
}

describe("scheduled task rows of the first paint and of the API", () => {
  beforeEach(() => {
    mocks.listScheduledTasks.mockReset();
    mocks.listRecentScheduledTaskRuns.mockReset();
    mocks.listRecentScheduledTaskRuns.mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map(id => [id, [run(id)]])));
  });

  it.each([["a reader", reader], ["an approver who may read servers", approver]])("are the same rows for %s", async (_who, session) => {
    mocks.session.current = session;
    mocks.listScheduledTasks.mockResolvedValue([
      stored("own"),
      stored("other", { createdById: "u2", creator: { username: "bob", displayName: null } }),
      stored("once", { scheduleType: "ONCE", runAt: new Date("2026-03-01T09:30:00Z"), creator: null, createdById: null }),
    ]);

    const { painted, fetched } = await bothPaths();

    // What crosses to the browser is already JSON: the response body and the page's props are one value.
    expect(painted.tasks).toEqual(JSON.parse(JSON.stringify(painted.tasks)));
    expect(fetched.tasks).toEqual(painted.tasks);
    expect(fetched.hasMore).toBe(painted.initialHasMore);
    expect(fetched.tasks).toHaveLength(3);
    // One query shape for both: 200 rows and one more, from the start.
    expect(mocks.listScheduledTasks.mock.calls).toEqual([[201, session, 0], [201, session, 0]]);
  });

  it("hide from both what the reader may not see, and say the rest in the reader's language", async () => {
    mocks.session.current = reader;
    mocks.listScheduledTasks.mockResolvedValue([stored("own"), stored("other", { createdById: "u2" })]);

    const { painted, fetched } = await bothPaths();
    const [own, other] = fetched.tasks as [Record<string, unknown>, Record<string, unknown>];

    // Another author's task: no command, no output, no runs. Without server:read, no targets either.
    expect(other).toMatchObject({ canReadBody: false, command: "", reason: null, plan: null, verificationCommand: null, lastResult: null, recentRuns: [], serverIds: [], targets: [] });
    expect(mocks.listRecentScheduledTaskRuns).toHaveBeenCalledWith(["own"], reader);
    expect(own).toMatchObject({
      command: "journalctl --vacuum-time=7d",
      cronDescription: "Every day at 2:00",
      lastResult: "Command request cmd_9 completed",
      recentRuns: [{ id: "own", commandRequestId: "cmd_own", status: "COMPLETED", manual: false, dispatchedAt: "2026-01-01T02:00:00.000Z", completedAt: "2026-01-01T02:00:04.000Z" }],
      creator: { username: "alice", displayName: "Alice" },
    });
    expect(painted.tasks).toEqual(fetched.tasks);
  });

  it("carry exactly the fields the list declares", async () => {
    mocks.session.current = approver;
    mocks.listScheduledTasks.mockResolvedValue([stored("own")]);

    const { fetched } = await bothPaths();

    // API tokens read this list too: a field leaves it, or joins it, on purpose.
    expect(Object.keys(fetched.tasks[0]!).sort()).toEqual([
      "approvalRequired", "canReadBody", "command", "createdAt", "creator", "cronDescription", "cronExpression", "id", "lastResult",
      "lastRunAt", "latestFailure", "name", "nextRunAt", "plan", "reason", "recentRuns", "riskLevel", "riskReasons", "rollbackCommand",
      "runAt", "runCount", "scheduleType", "serverIds", "source", "status", "targets", "templateId", "verificationCommand",
    ]);
    expect(fetched.tasks[0]!.creator).toEqual({ username: "alice", displayName: "Alice" });
  });

  it("say that more follow when a 201st task exists", async () => {
    mocks.session.current = reader;
    mocks.listScheduledTasks.mockResolvedValue(Array.from({ length: 201 }, (_, index) => stored(`t${index}`)));

    const { painted, fetched } = await bothPaths();

    expect(fetched.tasks).toHaveLength(200);
    expect(fetched.hasMore).toBe(true);
    expect(painted.initialHasMore).toBe(true);
    expect(painted.tasks).toHaveLength(200);
  });
});
