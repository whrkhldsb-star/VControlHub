import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, collectServerMetricsMock, tcpProbeMock, createNotificationMock, fetchWebhookSafelyMock, sendAlertEmailMock, sendAlertTelegramMock, runPlaybookMock } = vi.hoisted(() => ({
  prismaMock: {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    auditLog: { create: vi.fn() },
    $transaction<T>(callback: (tx: unknown) => Promise<T>) { return callback(this); },
    setting: { findUnique: vi.fn(), findMany: vi.fn(async () => []) },
    server: {
      findMany: vi.fn(),
    },
    alertRule: {
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    alertIncident: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: vi.fn(),
    },
    user: {
      findMany: vi.fn(),
    },
    metricSnapshot: {
      findMany: vi.fn(),
      create: vi.fn(),
    },
  },
  collectServerMetricsMock: vi.fn(),
  tcpProbeMock: vi.fn(),
  createNotificationMock: vi.fn(),
  fetchWebhookSafelyMock: vi.fn(),
  sendAlertEmailMock: vi.fn(),
  sendAlertTelegramMock: vi.fn(),
  runPlaybookMock: vi.fn(),
}));

const openCpuIncident = {
  id: "inc1", status: "OPEN", level: 1, serverName: "Prod", metric: "cpu_usage",
  createdAt: new Date("2026-05-25T00:00:00.000Z"),
};

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/server/monitor", () => ({ collectServerMetrics: collectServerMetricsMock }));
// Stub the network probe so alert tests don't open real sockets (probe
// integration lives in service-collect.test.ts).
vi.mock("@/lib/server/connectivity", () => ({ tcpProbe: tcpProbeMock }));
vi.mock("@/lib/alert/delivery-intent", async (original) => ({
  ...await original<typeof import("@/lib/alert/delivery-intent")>(),
  currentDeliveryChannels: async () => ["in_app", "webhook", "email", "telegram"],
}));
vi.mock("@/lib/notification/service", () => ({
  createNotification: createNotificationMock,
  createNotificationOnce: (input: unknown) => createNotificationMock(input),
}));
vi.mock("@/lib/notification/email", () => ({ sendAlertEmail: sendAlertEmailMock }));
vi.mock("@/lib/notification/telegram", () => ({ sendAlertTelegram: sendAlertTelegramMock }));
vi.mock("@/lib/security/webhook-url", () => ({ fetchWebhookSafely: fetchWebhookSafelyMock }));
vi.mock("@/lib/alert/remediation", () => ({ queueIncidentRemediation: runPlaybookMock }));
vi.mock("@/lib/health/capacity-service", () => ({ getCapacityForecast: async () => ({ servers: [] }) }));

import { configurationDigest } from "@/lib/alert/channel-grants";
import { evaluateAlerts } from "../service";
import { isNowInAlertSilenceWindow } from "@/lib/alert/silence-window";

function cpuMetrics(cpu: number) {
  return {
    cpu: { usagePercent: cpu, cores: 4, loadAvg: [1.0, 0.8, 0.6] as [number, number, number] },
    memory: { usagePercent: 30 },
    disk: [{ usagePercent: 40 }],
    network: [{ iface: "eth0", rxBytes: 1024000, txBytes: 512000 }],
    uptime: "1h",
    timestamp: new Date().toISOString(),
  };
}

describe("evaluateAlerts", () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    // default to "host is up" so the existing alert tests continue
    // to drive collectServerMetrics. The service-collect.test.ts file
    // exercises the failure / warning paths explicitly.
    tcpProbeMock.mockResolvedValue({ ok: true, latencyMs: 5 });
    prismaMock.server.findMany.mockReset().mockResolvedValue([{ id: "srv1", name: "Prod", host: "10.0.0.1", port: 22, enabled: true }]);
    prismaMock.user.findMany.mockResolvedValue([{ id: "admin1" }]);
    prismaMock.alertRule.update.mockResolvedValue({});
    prismaMock.alertRule.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.alertIncident.findUnique.mockResolvedValue(null);
    prismaMock.alertIncident.findMany.mockResolvedValue([]);
    prismaMock.alertIncident.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "inc1",
      ...data,
    }));
    prismaMock.alertIncident.update.mockResolvedValue({});
    createNotificationMock.mockResolvedValue({});
    fetchWebhookSafelyMock.mockResolvedValue({ ok: true });
    sendAlertEmailMock.mockResolvedValue({ accepted: ["ops@example.com"], rejected: [] });
    sendAlertTelegramMock.mockResolvedValue({ accepted: [{ chatId: "100200300", messageId: 1 }], rejected: [] });
    runPlaybookMock.mockResolvedValue(undefined);
  });

  it("evaluates only platform and live customers' rules on a fleet-wide pass", async () => {
    // A deleted customer's rules kept notifying its channels after removal.
    prismaMock.alertRule.findMany.mockResolvedValue([]);
    await evaluateAlerts();
    expect(prismaMock.alertRule.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ enabled: true, OR: [{ teamId: null }, { team: { deletedAt: null } }] }),
    }));
    // A manual, team-scoped pass keeps the caller's scope.
    prismaMock.alertRule.findMany.mockClear();
    await evaluateAlerts({ ruleWhere: { teamId: "team_1" } });
    expect(prismaMock.alertRule.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { enabled: true, AND: [{ OR: [{ teamId: null }, { team: { deletedAt: null } }] }, { teamId: "team_1" }] } }));
    await evaluateAlerts({ ruleWhere: {} });
    expect(prismaMock.alertRule.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { enabled: true, AND: [{ OR: [{ teamId: null }, { team: { deletedAt: null } }] }, {}] } }));
  });

  const rule = {
    id: "sustained", name: "CPU", metric: "cpu_usage", threshold: 80, operator: "gte", enabled: true,
    teamId: null, webhookUrl: null, escalationMinutes: 30, onCallUserIds: [],
    durationSeconds: 0, matchState: {}, cooldownMinutes: 0, silenceWindows: [], serverIds: [], excludedServerIds: [], notifyChannels: ["in_app"], playbookIds: [],
  };

  it.each([false, true])("breaks a pending CPU duration on a missing sample without closing an incident (open=%s)", async (open) => {
    const matchState = { srv1: "2026-05-25T00:00:00.000Z" };
    prismaMock.alertRule.findMany.mockResolvedValueOnce([{ ...rule, durationSeconds: 180, matchState }]);
    if (open) prismaMock.alertIncident.findMany.mockResolvedValueOnce([{ fingerprint: "sustained::srv1::cpu_usage" }]);
    tcpProbeMock.mockResolvedValueOnce({ ok: false, error: "offline" });
    await evaluateAlerts();
    expect(prismaMock.alertIncident.create).not.toHaveBeenCalled();
    expect(prismaMock.alertIncident.update).not.toHaveBeenCalled();
    if (open) expect(prismaMock.alertRule.updateMany).not.toHaveBeenCalled();
    else expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { matchState: {} } }));
  });

  it("scopes the manual probe query to readable targets and skips all probes for capacity-only rules", async () => {
    const session = { userId: "reader", roles: ["operator" as const], currentTeamId: "own" };
    const options = { ruleWhere: { teamId: "own" }, session };
    prismaMock.alertRule.findMany.mockResolvedValueOnce([{ ...rule, metric: "capacity_disk_days", teamId: "own" }]);
    await evaluateAlerts(options);
    expect(prismaMock.server.findMany).not.toHaveBeenCalled();
    expect(tcpProbeMock).not.toHaveBeenCalled();
    prismaMock.alertRule.findMany.mockResolvedValueOnce([{ ...rule, teamId: "own", serverIds: ["srv1"], excludedServerIds: [] }]);
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(10));
    await evaluateAlerts(options);
    expect(prismaMock.server.findMany.mock.calls[0]![0].where.AND).toEqual([
      { enabled: true, OR: [{ teamId: "own", id: { in: ["srv1"] } }] },
      { OR: [{ teamId: null }, { team: { deletedAt: null } }] },
      expect.objectContaining({ AND: expect.arrayContaining([{ teamId: "own" }]) }),
    ]);
    expect(tcpProbeMock).toHaveBeenCalledOnce();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalledWith(expect.objectContaining({ sql: expect.stringContaining("traffic_snapshots") }));
  });

  it("retries a due OPEN delivery one minute into a one-hour duration, even with a legacy reset stamp", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const opened = new Date("2026-05-25T01:00:00Z");
    vi.setSystemTime(new Date(opened.getTime() + 60_000));
    prismaMock.setting.findUnique.mockImplementation(async ({ where }) => where.key.startsWith("alerts.intent.") ? { value: JSON.stringify({
      version: configurationDigest({ ...rule, durationSeconds: 3600 }), openedAt: null,
    }) } : null);
    prismaMock.alertRule.findMany.mockResolvedValueOnce([{ ...rule, durationSeconds: 3600, matchState: { srv1: opened.toISOString() } }]);
    prismaMock.alertIncident.findMany.mockResolvedValueOnce([{ fingerprint: "sustained::srv1::cpu_usage" }]);
    prismaMock.alertIncident.findUnique.mockResolvedValueOnce({
      id: "existing", level: 1, status: "OPEN", pendingNotifyChannels: ["in_app"], notifyAttempts: 1, nextNotifyAt: new Date(), lastNotifiedAt: opened,
    });
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));
    await evaluateAlerts();
    expect(createNotificationMock).toHaveBeenCalledOnce();
    expect(prismaMock.alertIncident.create).not.toHaveBeenCalled();
    expect(prismaMock.alertRule.updateMany).not.toHaveBeenCalled();
  });

  it("defers the second host when delivery of the first host crosses the silence boundary", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-25T13:59:59Z"));
    prismaMock.alertRule.findMany.mockResolvedValue([{ ...rule, silenceWindows: ["22:00-23:00"] }]);
    prismaMock.server.findMany.mockResolvedValue(["a", "b"].map((id) => ({ id, name: id, host: id, port: 22, enabled: true })));
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));
    createNotificationMock.mockImplementationOnce(async () => { vi.setSystemTime(new Date("2026-05-25T14:00:01Z")); });
    await evaluateAlerts();
    expect(prismaMock.alertIncident.create).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({ serverId: "a" }) });
    expect(runPlaybookMock).toHaveBeenCalledOnce();
    vi.setSystemTime(new Date("2026-05-25T15:01:00Z"));
    await evaluateAlerts();
    expect(prismaMock.alertIncident.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ serverId: "b" }) });
  });

  it("does not trigger rules with durationSeconds until the condition is sustained", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:00:00.000Z"));
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule1",
        name: "CPU high for a while",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 60,
        enabled: true,
        lastTriggeredAt: null,
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["in_app"],
        webhookUrl: null,
      },
    ]);
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));

    await evaluateAlerts();

    expect(createNotificationMock).not.toHaveBeenCalled();
    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith({
      where: { id: "rule1" },
      data: expect.objectContaining({
        matchState: { srv1: "2026-05-25T00:00:00.000Z" },
      }),
    });

    vi.setSystemTime(new Date("2026-05-25T00:01:01.000Z"));
    prismaMock.alertRule.updateMany.mockClear();
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule1",
        name: "CPU high for a while",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 60,
        enabled: true,
        lastTriggeredAt: null,
        matchState: { srv1: "2026-05-25T00:00:00.000Z" },
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["in_app"],
        webhookUrl: null,
      },
    ]);

    await evaluateAlerts();
    // The wall clock has advanced, but the Agent returned the same report.
    expect(createNotificationMock).not.toHaveBeenCalled();
    expect(prismaMock.alertIncident.create).not.toHaveBeenCalled();
    collectServerMetricsMock.mockResolvedValueOnce({ ...cpuMetrics(95), timestamp: "2026-05-24T23:59:59.000Z" });
    await evaluateAlerts();
    expect(prismaMock.alertIncident.create).not.toHaveBeenCalled();

    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));
    await evaluateAlerts();
    expect(createNotificationMock).toHaveBeenCalledWith(expect.objectContaining({ userId: "admin1", type: "server_alert" }));
    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith({
      where: { id: "rule1" },
      data: expect.objectContaining({
        lastTriggeredAt: new Date("2026-05-25T00:01:01.000Z"),
        matchState: { srv1: "2026-05-25T00:00:00.000Z" },
      }),
    });
  });

  it.each([{ serverIds: [] }, { serverIds: ["srv1", "foreign"] }])("only evaluates customer servers and stamps their playbooks ($serverIds)", async ({ serverIds }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:01:30.000Z"));
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule_auto",
        name: "CPU automation",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 0,
        enabled: true,
        lastTriggeredAt: null,
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds, excludedServerIds: [],
        teamId: "team1",
        notifyChannels: ["in_app"],
        playbookIds: ["pb_restart", "pb_notify"],
        webhookUrl: null,
      },
    ]);
    prismaMock.server.findMany.mockImplementation(async ({ where }) =>
      where.teamId === "team1"
        ? [{ id: "srv1" }]
        : [
          { id: "srv1", name: "Own", host: "10.0.0.1", port: 22, enabled: true },
          { id: "foreign", name: "Foreign", host: "10.0.0.2", port: 22, enabled: true },
        ],
    );
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));

    await evaluateAlerts();

    expect(prismaMock.alertIncident.create).toHaveBeenCalledTimes(1);
    expect(runPlaybookMock).toHaveBeenCalledExactlyOnceWith(prismaMock, expect.objectContaining({
      ruleId: "rule_auto", teamId: "team1", serverId: "srv1", playbookIds: ["pb_restart", "pb_notify"],
      metric: "cpu_usage", value: 95,
    }), "inc1", expect.any(Date));
    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith({
      where: { id: "rule_auto" },
      data: expect.objectContaining({ lastTriggeredAt: new Date("2026-05-25T00:01:30.000Z") }),
    });
  });

  it("passes over a server the rule leaves out, and forgets when it began to match there", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-25T00:10:00.000Z"));
    prismaMock.alertRule.findMany.mockResolvedValue([{
      ...rule, durationSeconds: 60, excludedServerIds: ["busy"], matchState: { busy: "2026-05-25T00:00:00.000Z", calm: "2026-05-25T00:00:00.000Z" },
    }]);
    prismaMock.server.findMany.mockResolvedValue(["busy", "calm"].map((id) => ({ id, name: id, host: id, port: 22, enabled: true })));
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));

    await evaluateAlerts();

    // Neither measured for this rule nor reported by it.
    expect(prismaMock.server.findMany.mock.calls[0]![0].where.AND).toContainEqual({ enabled: true, OR: [{ id: { notIn: ["busy"] } }] });
    expect(prismaMock.alertIncident.create).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({ serverId: "calm" }) });
    // Watched again later, the server starts its duration anew.
    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "sustained" }),
      data: expect.objectContaining({ matchState: { calm: "2026-05-25T00:00:00.000Z" } }),
    });
  });

  it("clears pending sustained alert state once the condition recovers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:02:00.000Z"));
    // Open incident exists so resolve can notify; duration stamp is per-server.
    prismaMock.alertIncident.findUnique.mockResolvedValue(openCpuIncident);
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule1",
        name: "CPU high for a while",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 60,
        enabled: true,
        lastTriggeredAt: null,
        // The per-server stamp is the match start.
        matchState: { srv1: "2026-05-25T00:00:00.000Z" },
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["in_app"],
        webhookUrl: null,
      },
    ]);
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(20));

    await evaluateAlerts();

    // Alert resolved — in-app notification should be sent
    expect(createNotificationMock).toHaveBeenCalledWith(expect.objectContaining({ userId: "admin1", type: "alert_resolved" }));
    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith({
      where: { id: "rule1" },
      data: expect.objectContaining({
        matchState: {},
      }),
    });
  });

  it("closes a recovered server's incident even when the rule's match stamp for it is gone", async () => {
    // Recovery was read from the per-server stamp alone. A stamp lost to a concurrent evaluation (the write is a
    // compare-and-set) or cleared by an edit of the rule left the incident open for good.
    prismaMock.alertIncident.findMany.mockImplementation(async (args: { select?: { fingerprint?: boolean } }) =>
      args?.select?.fingerprint ? [{ fingerprint: "rule1::srv1::cpu_usage" }] : []);
    prismaMock.alertIncident.findUnique.mockResolvedValue(openCpuIncident);
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule1",
        name: "CPU high",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 0,
        enabled: true,
        lastTriggeredAt: null,
        matchState: {},
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["in_app"],
        webhookUrl: null,
      },
    ]);
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(20));

    await evaluateAlerts();

    expect(prismaMock.alertIncident.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "inc1" }),
      data: expect.objectContaining({ status: "RESOLVED" }),
    }));
    expect(createNotificationMock).toHaveBeenCalledWith(expect.objectContaining({ userId: "admin1", type: "alert_resolved" }));
  });

  it("does not fire a server_offline alert for an administratively disabled host", async () => {
    // A disabled host is reported as status "offline" for the dashboard chip,
    // but disabling is not a network outage. An explicit-target server_offline
    // rule must not raise a false "offline" alert (nor a false "back online"
    // resolution) just because the host was turned off in the UI.
    prismaMock.server.findMany.mockResolvedValue([
      { id: "srv1", name: "Retired", host: "10.0.0.1", port: 22, enabled: false },
    ]);
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule_off",
        name: "Server offline",
        metric: "server_offline",
        threshold: 1,
        operator: "eq",
        durationSeconds: 0,
        enabled: true,
        lastTriggeredAt: null,
        matchState: {},
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: ["srv1"], excludedServerIds: [],
        notifyChannels: ["in_app"],
        webhookUrl: null,
      },
    ]);

    await evaluateAlerts();

    expect(prismaMock.alertIncident.create).not.toHaveBeenCalled();
    expect(createNotificationMock).not.toHaveBeenCalled();
    // The disabled host never reaches metric collection.
    expect(collectServerMetricsMock).not.toHaveBeenCalled();
  });

  it("waits out the duration for a server without a match start of its own", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:00:00.000Z"));
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule1",
        name: "CPU high for a while",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 60,
        enabled: true,
        lastTriggeredAt: null,
        matchState: null,
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["in_app"],
        webhookUrl: null,
      },
    ]);
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));

    await evaluateAlerts();

    expect(prismaMock.alertIncident.create).not.toHaveBeenCalled();
    expect(createNotificationMock).not.toHaveBeenCalled();
    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith({
      where: { id: "rule1" },
      data: expect.objectContaining({
        matchState: { srv1: "2026-05-25T00:00:00.000Z" },
      }),
    });
  });

  it("resolves only the hosts whose match start the rule holds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T01:05:00.000Z"));
    prismaMock.server.findMany.mockResolvedValue([
      { id: "srv1", name: "Hot", host: "10.0.0.1", port: 22, enabled: true },
      { id: "srv2", name: "Cool", host: "10.0.0.2", port: 22, enabled: true },
    ]);
    // Only Hot has an open incident; Cool is healthy with no match key.
    prismaMock.alertIncident.findUnique.mockImplementation(async ({ where }: { where: { fingerprint: string } }) => {
      if (where.fingerprint.includes("srv1")) {
        return { ...openCpuIncident, id: "inc_hot", serverName: "Hot" };
      }
      return null;
    });
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule_scope",
        name: "CPU scoped",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 60,
        enabled: true,
        lastTriggeredAt: null,
        matchState: { srv1: "2026-05-25T01:00:00.000Z" },
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["in_app"],
        webhookUrl: null,
      },
    ]);
    collectServerMetricsMock
      .mockResolvedValueOnce(cpuMetrics(20)) // srv1 recovers
      .mockResolvedValueOnce(cpuMetrics(10)); // srv2 always healthy

    await evaluateAlerts();

    expect(createNotificationMock).toHaveBeenCalledTimes(1);
    expect(createNotificationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "alert_resolved",
        title: expect.stringContaining("Hot"),
      }),
    );
    expect(createNotificationMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("Cool") }),
    );
    // matchState should drop only srv1
    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith({
      where: { id: "rule_scope" },
      data: expect.objectContaining({
        matchState: {},
      }),
    });
  });

  it("tracks durationSeconds independently per server (matchState map)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T01:00:00.000Z"));
    prismaMock.server.findMany.mockResolvedValue([
      { id: "srv1", name: "Prod-A", host: "10.0.0.1", port: 22, enabled: true },
      { id: "srv2", name: "Prod-B", host: "10.0.0.2", port: 22, enabled: true },
    ]);
    // srv1 already sustained; srv2 first match this tick
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule_multi",
        name: "CPU multi",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 60,
        enabled: true,
        lastTriggeredAt: null,
        matchState: { srv1: "2026-05-25T00:58:00.000Z" },
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["in_app"],
        webhookUrl: null,
      },
    ]);
    collectServerMetricsMock
      .mockResolvedValueOnce(cpuMetrics(95))
      .mockResolvedValueOnce(cpuMetrics(90));

    await evaluateAlerts();

    // Only srv1 has met duration; srv2 should only stamp matchState
    expect(createNotificationMock).toHaveBeenCalledTimes(1);
    expect(createNotificationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "admin1",
        type: "server_alert",
        title: expect.stringContaining("Prod-A"),
      }),
    );
    // Final persist should keep both server keys
    const updates = prismaMock.alertRule.updateMany.mock.calls.map((c) => c[0]);
    const withMatch = updates.find(
      (u) => u?.data?.matchState && typeof u.data.matchState === "object" && "srv2" in u.data.matchState,
    );
    expect(withMatch?.data.matchState.srv2).toBe("2026-05-25T01:00:00.000Z");
    expect(withMatch?.data.matchState.srv1).toBeTruthy();
  });

  it("detects same-day and overnight alert silence windows in application time (Asia/Shanghai)", () => {
    expect(isNowInAlertSilenceWindow(["09:00-17:00"], new Date("2026-05-25T10:30:00+08:00"))).toBe(true);
    expect(isNowInAlertSilenceWindow(["09:00-17:00"], new Date("2026-05-25T17:00:00+08:00"))).toBe(false);
    expect(isNowInAlertSilenceWindow(["22:00-08:00"], new Date("2026-05-25T23:15:00+08:00"))).toBe(true);
    expect(isNowInAlertSilenceWindow(["22:00-08:00"], new Date("2026-05-25T07:59:00+08:00"))).toBe(true);
    expect(isNowInAlertSilenceWindow(["22:00-08:00"], new Date("2026-05-25T08:01:00+08:00"))).toBe(false);
    // Not the host's clock: 01:00 UTC is 09:00 in Beijing.
    expect(isNowInAlertSilenceWindow(["00:00-08:00"], new Date("2026-05-25T01:00:00Z"))).toBe(false);
    expect(isNowInAlertSilenceWindow(["00:00-08:00"], new Date("2026-05-24T17:00:00Z"))).toBe(true);
  });

  it("sends email alerts through the SMTP alert channel when a rule triggers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:03:00.000Z"));
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule_email",
        name: "CPU email",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 0,
        enabled: true,
        lastTriggeredAt: null,
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["email"],
        webhookUrl: null,
      },
    ]);
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));

    await evaluateAlerts();

    expect(sendAlertEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      title: "告警：Prod CPU 使用率",
      message: "CPU email：CPU 使用率 ≥ 80%（当前 95%）",
      // The sentence says it all: metric keys and incident ids are for the webhook's receiver, a program.
      contextLines: expect.not.arrayContaining([expect.stringMatching(/cpu_usage|inc1/)]),
    }));
    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith({
      where: { id: "rule_email" },
      data: expect.objectContaining({ lastTriggeredAt: new Date("2026-05-25T00:03:00.000Z") }),
    });
  });

  it("sends Telegram alerts when a rule with the telegram channel triggers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:04:00.000Z"));
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule_telegram",
        name: "CPU telegram",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 0,
        enabled: true,
        lastTriggeredAt: null,
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["telegram"],
        webhookUrl: null,
      },
    ]);
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));

    await evaluateAlerts();

    expect(sendAlertTelegramMock).toHaveBeenCalledWith(expect.objectContaining({
      title: "告警：Prod CPU 使用率",
      message: "CPU telegram：CPU 使用率 ≥ 80%（当前 95%）",
    }));
    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith({
      where: { id: "rule_telegram" },
      data: expect.objectContaining({ lastTriggeredAt: new Date("2026-05-25T00:04:00.000Z") }),
    });
  });

  it("does not let telegram delivery failures prevent rule state updates", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:05:00.000Z"));
    sendAlertTelegramMock.mockRejectedValueOnce(new Error("network down"));
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule_tg_fail",
        name: "CPU telegram fail",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 0,
        enabled: true,
        lastTriggeredAt: null,
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["telegram"],
        webhookUrl: null,
      },
    ]);
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));

    await evaluateAlerts();

    expect(sendAlertTelegramMock).toHaveBeenCalled();
    // lastTriggeredAt 仍然要被更新 (best-effort 投递)
    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith({
      where: { id: "rule_tg_fail" },
      data: expect.objectContaining({ lastTriggeredAt: new Date("2026-05-25T00:05:00.000Z") }),
    });
  });

  it("skips notification delivery while an alert rule is inside a silence window", async () => {
    vi.useFakeTimers();
    // Explicit Asia/Shanghai offset so the check is independent of the runner's local TZ.
    vi.setSystemTime(new Date("2026-05-25T23:30:00+08:00"));
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule1",
        name: "CPU quiet hours",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 0,
        enabled: true,
        lastTriggeredAt: null,
        cooldownMinutes: 0,
        silenceWindows: ["22:00-08:00"],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["in_app", "webhook"],
        webhookUrl: "https://hooks.example.com/alert",
      },
    ]);
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));

    await evaluateAlerts();

    expect(createNotificationMock).not.toHaveBeenCalled();
    expect(fetchWebhookSafelyMock).not.toHaveBeenCalled();
    expect(prismaMock.alertRule.updateMany).not.toHaveBeenCalled();
  });

  it("persists match state with a compare-and-set on the rule's updatedAt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:06:00.000Z"));
    const ruleUpdatedAt = new Date("2026-05-25T00:05:59.000Z");
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule_cas",
        name: "CPU cas",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 0,
        enabled: true,
        lastTriggeredAt: null,
        matchState: {},
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["in_app"],
        webhookUrl: null,
        updatedAt: ruleUpdatedAt,
      },
    ]);
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));

    await evaluateAlerts();

    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledWith({
      where: { id: "rule_cas", updatedAt: ruleUpdatedAt },
      data: expect.objectContaining({
        matchState: { srv1: "2026-05-25T00:06:00.000Z" },
      }),
    });
  });

  it("loses the CAS race gracefully: no throw, no retry, in-memory state still drives this pass", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:07:00.000Z"));
    // Another evaluator won the write between our read and persist.
    prismaMock.alertRule.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.alertRule.findMany.mockResolvedValue([
      {
        id: "rule_cas_lost",
        name: "CPU cas lost",
        metric: "cpu_usage",
        threshold: 80,
        operator: "gte",
        durationSeconds: 0,
        enabled: true,
        lastTriggeredAt: null,
        matchState: {},
        cooldownMinutes: 0,
        silenceWindows: [],
        serverIds: [], excludedServerIds: [],
        notifyChannels: ["in_app"],
        webhookUrl: null,
        updatedAt: new Date("2026-05-25T00:06:59.000Z"),
      },
    ]);
    collectServerMetricsMock.mockResolvedValue(cpuMetrics(95));

    // Must not reject — a lost race is expected under concurrency.
    await evaluateAlerts();

    expect(prismaMock.alertRule.updateMany).toHaveBeenCalledTimes(1);
    // Exactly one persist attempt: the loser gives up instead of retrying
    // (a retry would clobber the winner's newer state).
    expect(createNotificationMock).toHaveBeenCalledTimes(1);
  });
});
