import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What reached a phone read "服务器离线：离线 = 1（当前 1）" and "CPU 使用率 ≥ 90（当前 90.6）". An offline alert says
 * the host does not answer and why, in words; a measured value carries its unit, with at most one decimal.
 */
const { open, resolve } = vi.hoisted(() => ({ open: vi.fn(), resolve: vi.fn() }));
vi.mock("@/lib/alert/incidents", () => ({
  buildAlertFingerprint: (rule: string, server: string | null, metric: string) => `${rule}::${server ?? "fleet"}::${metric}`,
  openOrRefreshAlertIncident: open,
  resolveAlertIncident: resolve,
}));
vi.mock("../alert-match-state", async (original) => ({
  ...await original<typeof import("../alert-match-state")>(),
  persistMatchState: vi.fn(),
}));

import { alertMetricUnit, alertValueText } from "@/lib/alert/metric-unit";
import { browserT } from "@/lib/i18n/browser-translations";
import { loadBrowserCatalog } from "@/lib/i18n/browser-translations";
import { evaluateAlertRule, type AlertRuleContext, type EvaluatedAlertRule } from "../alert-rule-evaluation";

const rule = (metric: string, operator: string, threshold: number) => ({
  id: `r-${metric}`, name: metric === "server_offline" ? "服务器离线" : "CPU 使用率过高（≥ 90%）", metric, operator, threshold, durationSeconds: 0,
  enabled: true, matchState: {}, lastTriggeredAt: null, cooldownMinutes: 30, silenceWindows: [], serverIds: [], excludedServerIds: [],
  notifyChannels: ["qq"], playbookIds: [], webhookUrl: null, escalationMinutes: 30, onCallUserIds: [], teamId: null, updatedAt: new Date(), version: "v",
}) as unknown as EvaluatedAlertRule;
const evaluate = (metric: string, operator: string, threshold: number, server: Record<string, unknown>) => evaluateAlertRule(rule(metric, operator, threshold), {
  servers: [{ serverId: "s1", serverName: "dev-box", host: "192.0.2.1", enabled: true, lastCheck: new Date().toISOString(), ...server }],
  openFingerprints: new Set(), serverIdsForTeam: async () => new Set(["s1"]),
} as unknown as AlertRuleContext);
const message = () => open.mock.calls.at(-1)![0].message as string;

beforeEach(() => {
  vi.clearAllMocks();
  open.mockResolvedValue({ fired: true });
});

describe("the words of an alert message", () => {
  it("says the host does not answer and why, from the sample's reason", async () => {
    await evaluate("server_offline", "gte", 1, { status: "offline", errorKind: "network", errorDetail: "Connection timeout (2000ms)", probeStatus: "failed" });
    expect(message()).toBe("服务器离线：主机没有响应：连接超时");
    await evaluate("server_offline", "gte", 1, { status: "offline", errorKind: "network", errorDetail: "EPROTO weird", probeStatus: "failed" });
    expect(message()).toBe("服务器离线：主机没有响应：EPROTO weird");
  });

  it("writes the threshold and the value with the metric's unit and at most one decimal", async () => {
    await evaluate("cpu_usage", "gte", 90, { status: "warning", cpu: 90.64 });
    expect(message()).toBe("CPU 使用率过高（≥ 90%）：CPU 使用率 ≥ 90%（当前 90.6%）");
    await evaluate("network_in", "gt", 1000, { status: "healthy", networkInKbps: 1234.56 });
    expect(message()).toContain("网络流入 > 1000 KB/s（当前 1234.6 KB/s）");
    await evaluate("load_avg", "gt", 4, { status: "healthy", loadAvg1m: 5.25 });
    expect(message()).toContain("系统负载 > 4（当前 5.3）");
  });

  it("knows one unit per metric, in both languages", async () => {
    await Promise.all([loadBrowserCatalog("zh"), loadBrowserCatalog("en")]);
    expect(["cpu_usage", "network_out", "capacity_disk_days", "load_avg", "server_offline"].map(alertMetricUnit)).toEqual(["percent", "kbps", "days", null, null]);
    const en = (key: string, vars?: Record<string, string | number>) => browserT(key, "en", vars);
    const zh = (key: string, vars?: Record<string, string | number>) => browserT(key, "zh", vars);
    expect(alertValueText("capacity_cpu_days", 1, en)).toBe("1 day");
    expect(alertValueText("capacity_cpu_days", 13.46, en)).toBe("13.5 days");
    expect(alertValueText("capacity_cpu_days", 14, zh)).toBe("14 天");
    expect(alertValueText("swap_usage", 80, zh)).toBe("80%");
  });
});
