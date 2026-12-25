import { readFileSync } from "node:fs";
import path from "node:path";

import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db, audit, guard } = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    db: {
      $queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
      shareLink: { findFirst: fn(), findMany: fn(), findUniqueOrThrow: fn(), updateMany: fn(), deleteMany: fn() },
      shareAccessLog: { findMany: fn() }, team: { findFirst: fn() },
      alertRule: { findFirst: fn(), findUnique: fn() },
      alertIncident: { findMany: fn() },
      mediaItem: { findMany: fn(), createMany: fn(), updateMany: fn(), deleteMany: fn() },
      fileEntry: { findMany: fn() },
      ticket: { findFirst: fn() },
      server: { findMany: fn() },
      commandRequest: { findMany: fn() },
      backupRecord: { findFirst: fn(), findUnique: fn(), updateMany: fn(), deleteMany: fn() },
      user: { count: fn(), findMany: fn() },
      job: { count: fn() },
      notification: { deleteMany: fn() },
      storageNode: { findMany: fn() },
      userStorageAccess: { findMany: fn() },
      deploymentRollbackRun: { findMany: fn() },
    },
    audit: vi.fn(),
    guard: { session: null as unknown },
  };
});

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/concurrency/advisory-lock", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>(),
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notification/service", () => ({
  createNotification: vi.fn(async () => ({})),
  createNotificationOnce: vi.fn(async () => undefined),
  announceStoredNotifications: vi.fn(async () => undefined),
  notificationContentData: vi.fn(() => ({})),
  deleteNotification: vi.fn(),
  getUnreadCount: vi.fn(async () => 0),
  listUserNotifications: vi.fn(async () => []),
  markAllAsRead: vi.fn(),
  markAsRead: vi.fn(),
  STORED_NOTIFICATION_SELECT: {},
}));
vi.mock("@/lib/notification/email", () => ({ sendAlertEmail: vi.fn() }));
vi.mock("@/lib/notification/telegram", () => ({ sendAlertTelegram: vi.fn() }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: audit, writeAuditLog: audit }));
// The real guard authenticates; here it only hands the handler the session under test.
vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: vi.fn(async (request: Request, options: { bodySchema?: { safeParse: (raw: unknown) => { success: boolean; data?: unknown } } }, handler: (context: unknown) => Promise<Response>) => {
    let body: unknown;
    if (options.bodySchema) {
      const parsed = options.bodySchema.safeParse(await request.clone().json().catch(() => undefined));
      if (!parsed.success) return Response.json({ error: "VALIDATION_FAILED" }, { status: 400 });
      body = parsed.data;
    }
    try {
      return await handler({ session: guard.session, body });
    } catch (error) {
      return Response.json({ error: (error as Error).message }, { status: (error as { status?: number }).status ?? 500 });
    }
  }),
}));
vi.mock("@/lib/settings/request-locale", () => ({ requestLocale: vi.fn(async () => "zh") }));
const { summarizeTestDeliveries, updateAlertRule } = await import("@/lib/alert/service");
const { decodeAlertIncidentCursor, encodeAlertIncidentCursor, resolveAlertIncidentManually } = await import("@/lib/alert/incidents");
const incidentsRoute = await import("@/app/api/alert-incidents/route");

const ROOT = path.resolve(__dirname, "../../../..");
const text = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

/** The text of a `$queryRaw` tagged-template call, nested fragments included; values as `<value>`. */
function sqlText(call: unknown[]): string {
  const render = (value: unknown): string => {
    if (value && typeof value === "object" && "strings" in value && "values" in value) {
      const fragment = value as Prisma.Sql;
      return fragment.strings.map((part, index) => part + (index < fragment.values.length ? render(fragment.values[index]) : "")).join("");
    }
    return `<${String(value)}>`;
  };
  const [strings, ...values] = call as [ReadonlyArray<string>, ...unknown[]];
  return strings.map((part, index) => part + (index < values.length ? render(values[index]) : "")).join("").replace(/\s+/g, " ");
}

const admin = { userId: "u_admin", roles: ["admin" as const], currentTeamId: null };
const customerManager = { userId: "u_ops", roles: ["operator" as const], currentTeamId: "team_a" };

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: typeof db) => unknown)(db) : Promise.all(arg as unknown[])));
});

describe("S4-1 and S4-3: incidents follow \"check now\", and an action forgets an earlier error", () => {
  it("reloads incidents after evaluating, and clears the error when acknowledging or resolving", () => {
    const actions = text("src/app/alert-rules/use-alert-rule-actions.ts");
    expect(actions).toContain("await Promise.all([refresh(), loadIncidents()]);");
    const resolveStart = actions.indexOf("const resolveIncident = useCallback(");
    expect(actions.slice(resolveStart, actions.indexOf("await csrfFetch(", resolveStart))).toContain("setActionError(null);");
  });
});

describe("S4-2: a test send that reached nobody is not a success", () => {
  it("tells sent, partial, failed and skipped apart, in the API and on the page", () => {
    expect(summarizeTestDeliveries([{ status: "sent" }, { status: "skipped" }])).toBe("sent");
    expect(summarizeTestDeliveries([{ status: "sent" }, { status: "failed" }])).toBe("partial");
    expect(summarizeTestDeliveries([{ status: "failed" }, { status: "skipped" }])).toBe("failed");
    expect(summarizeTestDeliveries([{ status: "skipped" }])).toBe("skipped");
    expect(summarizeTestDeliveries([])).toBe("skipped");
    expect(text("src/app/alert-rules/alert-rules-sections.tsx")).toContain('t("alertRulesPage.testResult.nothingDelivered")');
  });
});

describe("S4-4: an acknowledged incident is not waiting for its channels", () => {
  it("answers no pending channels for an incident a person has acknowledged or resolved", async () => {
    guard.session = admin;
    const row = (status: string) => ({
      id: `i_${status}`, fingerprint: "f", ruleId: "r1", rule: { id: "r1", name: "cpu", escalationMinutes: 30, onCallUserIds: [], teamId: null },
      serverId: null, serverName: "web", metric: "cpu_usage", operator: "gte", threshold: 90, value: 95, status, level: 1, title: "t", message: "m",
      acknowledgedAt: null, acknowledgedBy: null, escalatedAt: null, lastNotifiedAt: null, pendingNotifyChannels: ["email"],
      nextNotifyAt: null, lastNotifyError: "smtp down", resolvedAt: null, recentOpenings: [], pushesHeld: false, createdAt: new Date("2026-12-01T00:00:00Z"),
    });
    db.$queryRaw.mockResolvedValueOnce([{ id: "i_OPEN" }, { id: "i_ACKNOWLEDGED" }]);
    db.alertIncident.findMany.mockResolvedValueOnce([row("OPEN"), row("ACKNOWLEDGED")]);
    const response = await incidentsRoute.GET(new Request("https://hub.test/api/alert-incidents"));
    const body = await response.json() as { incidents: Array<{ status: string; pendingNotifyChannels: string[] }>; nextCursor: string | null };
    expect(body.incidents.map((incident) => [incident.status, incident.pendingNotifyChannels])).toEqual([["OPEN", ["email"]], ["ACKNOWLEDGED", []]]);
    expect(body.nextCursor).toBeNull();
  });
});

describe("S4-5: a customer keeps the channels a platform administrator granted", () => {
  it("is refused only for adding a platform channel, not for keeping one", async () => {
    const existing = (channels: string[]) => ({
      teamId: "team_a", updatedAt: new Date(), metric: "cpu_usage", operator: "gte", threshold: 90, webhookUrl: null,
      enabled: true, playbookIds: [], serverIds: [], excludedServerIds: [], notifyChannels: channels,
    });
    db.alertRule.findFirst.mockResolvedValueOnce(existing(["in_app", "email"]));
    // Past the channel check, the edit reaches its transaction: stopped there on purpose.
    db.$transaction.mockRejectedValueOnce(new Error("reached the write"));
    await expect(updateAlertRule("r1", { threshold: 80, notifyChannels: ["in_app", "email"] }, customerManager)).rejects.toThrow("reached the write");

    db.alertRule.findFirst.mockResolvedValueOnce(existing(["in_app", "email"]));
    await expect(updateAlertRule("r1", { notifyChannels: ["in_app", "email", "telegram"] }, customerManager)).rejects.toThrow(/平台管理员|platform administrator/);
  });
});

describe("S4-6: incidents can be resolved by hand, and listed past the first 100", () => {
  it("pages with a cursor the list can read back, and refuses one it did not make", () => {
    const cursor = { status: "ACKNOWLEDGED" as const, level: 2, createdAt: new Date("2026-12-01T10:00:00.123Z"), id: "inc_9" };
    expect(decodeAlertIncidentCursor(encodeAlertIncidentCursor(cursor))).toEqual(cursor);
    for (const bad of ["", "!!", Buffer.from(JSON.stringify(["CLOSED", 1, "2026-01-01T00:00:00Z", "x"])).toString("base64url")]) {
      expect(decodeAlertIncidentCursor(bad)).toBeNull();
    }
  });

  it("resolves the round the person saw, inside the same reach as an acknowledgement", async () => {
    const openedAt = new Date("2026-12-01T00:00:00Z");
    db.$queryRaw
      .mockResolvedValueOnce([{ id: "inc_1", status: "ACKNOWLEDGED", createdAt: openedAt, teamId: "team_a" }])
      .mockResolvedValueOnce([{ id: "inc_1", status: "RESOLVED", createdAt: openedAt, teamId: "team_a" }]);
    await expect(resolveAlertIncidentManually({ incidentId: "inc_1", userId: "u_ops", openedAt, session: customerManager })).resolves.toMatchObject({ status: "RESOLVED" });
    const update = sqlText(db.$queryRaw.mock.calls[1]!);
    expect(update).toContain(`SET status = 'RESOLVED'`);
    expect(update).toContain(`"pendingNotifyChannels" = ARRAY[]::text[]`);
    expect(update).toContain(`r."teamId" = <team_a>`);

    db.$queryRaw.mockResolvedValueOnce([{ id: "inc_1", status: "OPEN", createdAt: new Date("2026-12-02T00:00:00Z"), teamId: "team_a" }]);
    await expect(resolveAlertIncidentManually({ incidentId: "inc_1", userId: "u_ops", openedAt, session: customerManager })).rejects.toMatchObject({ status: 409 });
  });

  it("audits a manual resolution under its own action", () => {
    expect(text("src/app/api/alert-incidents/route.ts")).toContain('"alert_incident.resolve"');
  });
});
