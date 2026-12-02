import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  openOrRefreshMock,
  resolveMock,
  getCapacityForecastMock,
  alertRuleUpdateMock,
  teamServersMock,
} = vi.hoisted(() => ({
  openOrRefreshMock: vi.fn(),
  resolveMock: vi.fn(),
  getCapacityForecastMock: vi.fn(),
  alertRuleUpdateMock: vi.fn(),
  teamServersMock: vi.fn(),
}));

vi.mock("@/lib/alert/incidents", () => ({
  openOrRefreshAlertIncident: openOrRefreshMock,
  resolveAlertIncident: resolveMock,
}));

vi.mock("@/lib/health/capacity-service", () => ({
  getCapacityForecast: getCapacityForecastMock,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    alertRule: { updateMany: alertRuleUpdateMock },
    server: { findMany: teamServersMock },
  },
}));

vi.mock("@/lib/health/service-types", () => ({
  isNowInAlertSilenceWindow: () => false,
}));

import {
  capacityMetricKeyFromAlertMetric,
  daysValueFromServerForecast,
  evaluateCapacityLinkedAlerts,
  isCapacityAlertMetric,
  resetCapacityForecastCache,
} from "../capacity-alert-link";
import type { ServerCapacityForecast } from "../capacity-predict";
import { sampledEndpoint } from "../sample-binding";

function serverForecast(partial: Partial<ServerCapacityForecast> & { serverId: string }): ServerCapacityForecast {
  return {
    serverId: partial.serverId,
    serverName: partial.serverName ?? partial.serverId,
    host: null,
    overallRisk: partial.overallRisk ?? "warning",
    sampleCount: 20,
    latestSampleAt: new Date().toISOString(),
    metrics: partial.metrics ?? [
      {
        metric: "disk",
        sampleCount: 20,
        windowHours: 168,
        dataSpanHours: 100,
        latest: 70,
        slopePerDay: 1.5,
        r2: 0.9,
        projected: 91,
        horizonDays: 14,
        daysUntil85: 10,
        daysUntil95: 16,
        risk: "warning",
        reason: "ok",
      },
    ],
  };
}

describe("capacity alert metric helpers", () => {
  it("recognizes capacity_* metrics", () => {
    expect(isCapacityAlertMetric("capacity_disk_days")).toBe(true);
    expect(isCapacityAlertMetric("cpu_usage")).toBe(false);
    expect(capacityMetricKeyFromAlertMetric("capacity_cpu_days")).toBe("cpu");
  });

  it("reads daysUntil85 from forecast rows", () => {
    const s = serverForecast({ serverId: "s1" });
    expect(daysValueFromServerForecast(s, "disk")).toEqual({
      value: 10,
      reason: "ok",
    });
  });
});

describe("evaluateCapacityLinkedAlerts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The forecast is cached for 15 min in production (A2-11); each case here brings its own.
    resetCapacityForecastCache();
    teamServersMock.mockImplementation(async ({ where }) => where.AND[0].OR.map(({ id }: { id: string }) => ({ id })));
    openOrRefreshMock.mockResolvedValue({
      incidentId: "inc1",
      created: true,
      fired: true,
      notified: true,
      level: 1,
    });
    resolveMock.mockResolvedValue({ resolved: true, incidentId: "inc1" });
    alertRuleUpdateMock.mockResolvedValue({ count: 1 });
  });

  it.each([null, "customer"])("revalidates enabled hosts and live ownership on each use of a cached forecast (team %s)", async (teamId) => {
    const rule = {
      id: "capacity", name: "Capacity", metric: "capacity_disk_days", operator: "lte", threshold: 14, teamId,
      enabled: true, durationSeconds: 0, matchState: {}, updatedAt: new Date(), lastMatchedAt: null, lastTriggeredAt: null,
      cooldownMinutes: 0, silenceWindows: [], serverIds: [], notifyChannels: ["in_app"], playbookIds: ["book"], webhookUrl: null, onCallUserIds: [],
    };
    const endpoint = { teamId: "customer", host: "old.example", enabled: true, username: "user", port: 22,
      hostKeySha256: "pin", agentTokenHash: null, managementMode: "DIRECT" };
    getCapacityForecastMock.mockResolvedValue({ summary: { generatedAt: new Date().toISOString() },
      servers: [{ ...serverForecast({ serverId: "host" }), [sampledEndpoint]: endpoint }] });
    let live = { id: "host", ...endpoint };
    teamServersMock.mockImplementation(async ({ where }) => {
      const candidates = where.AND?.[0]?.OR ?? where.id.in.map((id: string) => ({ id }));
      return candidates.some((candidate: Partial<typeof live>) =>
        (Object.keys(candidate) as (keyof typeof live)[]).every(key => candidate[key] === live[key])) ? [{ id: live.id }] : [];
    });
    expect((await evaluateCapacityLinkedAlerts([{ ...rule, version: "rule-v1" }])).fired).toBe(1);
    expect(openOrRefreshMock.mock.calls[0]![0].evaluation[sampledEndpoint]).toEqual(endpoint);
    // Even a platform rule sees this id as enabled after a transfer; a tenant rule still sees a changed host in its own team.
    live = teamId ? { ...live, host: "replacement.example" } : { ...live, teamId: "replacement-owner" };
    expect((await evaluateCapacityLinkedAlerts([rule])).fired).toBe(0);
    expect(getCapacityForecastMock).toHaveBeenCalledOnce();
    expect(openOrRefreshMock).toHaveBeenCalledOnce();
    expect(teamServersMock).toHaveBeenLastCalledWith({
      where: { enabled: true, ...(teamId ? { teamId } : {}), OR: [{ teamId: null }, { team: { deletedAt: null } }],
        AND: [{ OR: [{ id: "host", ...endpoint }] }] },
      select: { id: true },
    });
    const session = { userId: "reader", roles: ["operator" as const], currentTeamId: "customer" };
    await evaluateCapacityLinkedAlerts([rule], { session });
    expect(getCapacityForecastMock).toHaveBeenCalledTimes(2);
    expect(getCapacityForecastMock).toHaveBeenLastCalledWith(expect.objectContaining({ session }));
    expect(teamServersMock).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ AND: expect.arrayContaining([expect.objectContaining({ AND: expect.arrayContaining([{ teamId: "customer" }]) })]) }),
    }));
  });

  it.each([{ serverIds: [] }, { serverIds: ["s1", "foreign"] }])("fires a capacity rule only for its own customer ($serverIds)", async ({ serverIds }) => {
    teamServersMock.mockResolvedValue([{ id: "s1" }]);
    getCapacityForecastMock.mockResolvedValue({
      summary: {
        serverCount: 2,
        forecastable: 2,
        insufficientData: 0,
        byRisk: { ok: 0, watch: 0, warning: 2, critical: 0, insufficient_data: 0 },
        worstRisk: "warning",
        horizonDays: 90,
        windowHours: 168,
        generatedAt: new Date().toISOString(),
      },
      servers: [serverForecast({ serverId: "s1", serverName: "node-a" }), serverForecast({ serverId: "foreign" })],
    });

    const result = await evaluateCapacityLinkedAlerts(
      [
        {
          id: "rule_cap",
          name: "Disk capacity 14d",
          metric: "capacity_disk_days",
          threshold: 14,
          operator: "lte",
          enabled: true,
          durationSeconds: 0,
          matchState: {},
          updatedAt: new Date(),
          lastMatchedAt: null,
          lastTriggeredAt: null,
          cooldownMinutes: 30,
          silenceWindows: [],
          serverIds,
          teamId: "team1",
          notifyChannels: ["in_app"],
          playbookIds: ["pb1"],
          webhookUrl: null,
          onCallUserIds: [],
          escalationMinutes: 45,
        },
      ],
      { isSilent: () => false },
    );

    expect(result.fired).toBe(1);
    expect(openOrRefreshMock).toHaveBeenCalledTimes(1);
    expect(openOrRefreshMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ruleId: "rule_cap",
        playbookIds: ["pb1"],
        // The rule's own delay reaches the escalation (and its retried notice).
        escalationMinutes: 45,
        serverId: "s1",
        metric: "capacity_disk_days",
        value: 10,
        operator: "lte",
        threshold: 14,
      }),
    );
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it("keeps an open incident when the forecast has insufficient data (unknown is not recovered)", async () => {
    getCapacityForecastMock.mockResolvedValue({
      summary: {
        serverCount: 1,
        forecastable: 0,
        insufficientData: 1,
        byRisk: { ok: 0, watch: 0, warning: 0, critical: 0, insufficient_data: 1 },
        worstRisk: "insufficient_data",
        horizonDays: 90,
        windowHours: 168,
        generatedAt: new Date().toISOString(),
      },
      servers: [
        serverForecast({
          serverId: "s1",
          overallRisk: "insufficient_data",
          metrics: [
            {
              metric: "disk",
              sampleCount: 1,
              windowHours: 168,
              dataSpanHours: 1,
              latest: 50,
              slopePerDay: null,
              r2: null,
              projected: null,
              horizonDays: 14,
              daysUntil85: null,
              daysUntil95: null,
              risk: "insufficient_data",
              reason: "insufficient_data",
            },
          ],
        }),
      ],
    });

    const result = await evaluateCapacityLinkedAlerts(
      [
        {
          id: "rule_cap",
          name: "Disk capacity 14d",
          metric: "capacity_disk_days",
          threshold: 14,
          operator: "lte",
          enabled: true,
          durationSeconds: 0,
          matchState: {},
          updatedAt: new Date(),
          lastMatchedAt: null,
          lastTriggeredAt: null,
          cooldownMinutes: 30,
          silenceWindows: [],
          serverIds: ["s1"],
          notifyChannels: ["in_app"],
          playbookIds: [],
          webhookUrl: null,
          onCallUserIds: [],
        },
      ],
      { isSilent: () => false },
    );

    expect(result.resolved).toBe(0);
    expect(openOrRefreshMock).not.toHaveBeenCalled();
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it("does not inflate resolved when resolveAlertIncident finds no open incident", async () => {
    resolveMock.mockResolvedValue({ resolved: false });
    getCapacityForecastMock.mockResolvedValue({
      summary: {
        serverCount: 1,
        forecastable: 0,
        insufficientData: 1,
        byRisk: { ok: 0, watch: 0, warning: 0, critical: 0, insufficient_data: 1 },
        worstRisk: "insufficient_data",
        horizonDays: 90,
        windowHours: 168,
        generatedAt: new Date().toISOString(),
      },
      servers: [
        serverForecast({
          serverId: "s1",
          overallRisk: "ok",
          metrics: [
            {
              metric: "disk",
              sampleCount: 48,
              windowHours: 168,
              dataSpanHours: 48,
              latest: 50,
              slopePerDay: null,
              r2: null,
              projected: null,
              horizonDays: 14,
              daysUntil85: null,
              daysUntil95: null,
              // Flat usage: no longer projected to reach 85%.
              risk: "ok",
              reason: "not_projected",
            },
          ],
        }),
      ],
    });

    const result = await evaluateCapacityLinkedAlerts(
      [
        {
          id: "rule_cap",
          name: "Disk capacity 14d",
          metric: "capacity_disk_days",
          threshold: 14,
          operator: "lte",
          enabled: true,
          durationSeconds: 0,
          matchState: {},
          updatedAt: new Date(),
          lastMatchedAt: null,
          lastTriggeredAt: null,
          cooldownMinutes: 30,
          silenceWindows: [],
          serverIds: ["s1"],
          notifyChannels: ["in_app"],
          playbookIds: [],
          webhookUrl: null,
          onCallUserIds: [],
        },
      ],
      { isSilent: () => false },
    );

    expect(result.resolved).toBe(0);
    expect(resolveMock).toHaveBeenCalled();
  });

  it("still opens incidents for other hosts while rule lastTriggeredAt is recent", async () => {
    openOrRefreshMock
      .mockResolvedValueOnce({
        incidentId: "inc_s1",
        created: true,
        fired: true,
        notified: true,
        level: 1,
      })
      .mockResolvedValueOnce({
        incidentId: "inc_s2",
        created: true,
        fired: true,
        notified: true,
        level: 1,
      });
    getCapacityForecastMock.mockResolvedValue({
      summary: {
        serverCount: 2,
        forecastable: 2,
        insufficientData: 0,
        byRisk: { ok: 0, watch: 0, warning: 2, critical: 0, insufficient_data: 0 },
        worstRisk: "warning",
        horizonDays: 90,
        windowHours: 168,
        generatedAt: new Date().toISOString(),
      },
      servers: [
        serverForecast({ serverId: "s1", serverName: "node-a" }),
        serverForecast({ serverId: "s2", serverName: "node-b" }),
      ],
    });

    const result = await evaluateCapacityLinkedAlerts(
      [
        {
          id: "rule_multi",
          name: "Disk capacity multi",
          metric: "capacity_disk_days",
          threshold: 14,
          operator: "lte",
          enabled: true,
          durationSeconds: 0,
          matchState: {},
          updatedAt: new Date(),
          lastMatchedAt: new Date(Date.now() - 60_000),
          // Recent rule-level stamp must NOT block second host.
          lastTriggeredAt: new Date(Date.now() - 60_000),
          cooldownMinutes: 30,
          silenceWindows: [],
          serverIds: [],
          notifyChannels: ["in_app"],
          playbookIds: [],
          webhookUrl: null,
          onCallUserIds: [],
        },
      ],
      { isSilent: () => false },
    );

    expect(result.fired).toBe(2);
    expect(openOrRefreshMock).toHaveBeenCalledTimes(2);
    expect(alertRuleUpdateMock).toHaveBeenCalledTimes(1);
    expect(alertRuleUpdateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "rule_multi", updatedAt: expect.any(Date) },
        data: expect.objectContaining({
          lastTriggeredAt: expect.any(Date),
          lastMatchedAt: expect.any(Date),
        }),
      }),
    );
  });
});
