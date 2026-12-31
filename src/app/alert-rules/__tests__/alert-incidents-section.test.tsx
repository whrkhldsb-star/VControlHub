import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

import { AlertIncidentsSection, incidentRowId } from "../alert-incidents-section";
import type { AlertIncident } from "@/lib/alert/incident-dto";

function incident(id: string, overrides: Partial<AlertIncident> = {}): AlertIncident {
  return {
    id, ruleId: "rule_1", ruleName: "cpu guard", serverName: `web-${id}`, metric: "cpu_usage", status: "OPEN", level: 1,
    title: "CPU high", message: "cpu high", value: 97, threshold: 90, operator: "gte", acknowledgedAt: null,
    acknowledgedBy: null, escalatedAt: null, createdAt: "2026-11-01T00:00:00.000Z", canAcknowledge: true, ownedByPlatform: false,
    ...overrides,
  };
}

const actions = { incidentsLoading: false, busyAction: null, loadIncidents: vi.fn(async () => undefined), ackIncident: vi.fn(async () => undefined) };

describe("AlertIncidentsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
  });

  it("links the incident opening to its own playbook journal", () => {
    render(<AlertIncidentsSection {...actions} incidents={[incident("disk", {
      remediationJobs: [{ jobId: "job/a", name: "Free space", status: "completed" }],
    })]} />);
    expect(screen.getByRole("link", { name: "查看处置 · Free space · 已完成" })).toHaveAttribute("href", "/operation-tasks?task=job%2Fa");
  });

  it("links a group to its exact server once, only on pages the viewer can read", () => {
    const service = { serverId: "db/a", metric: "service_down" };
    const incidents = [incident("one", service), incident("two", service), incident("fleet", { serverId: null })];
    const { rerender } = render(<AlertIncidentsSection {...actions} incidents={incidents} />);
    expect(screen.queryByRole("link")).toBeNull();
    rerender(<AlertIncidentsSection {...actions} incidents={incidents} canReadHealth />);
    expect(screen.getByRole("link", { name: "查看指标趋势" })).toHaveAttribute("href", "/vps-status?server=db%2Fa");
    expect(screen.getAllByRole("link")).toHaveLength(1);
    rerender(<AlertIncidentsSection {...actions} incidents={incidents} canReadServers />);
    expect(screen.getByRole("link", { name: "诊断服务器" })).toHaveAttribute("href", "/servers?serverId=db%2Fa");
    expect(screen.getByRole("link", { name: "查看这台服务器的服务" })).toHaveAttribute("href", "/servers/db%2Fa/services");
    expect(screen.getAllByRole("link")).toHaveLength(2);
  });

  it("groups rules by server id and metric while keeping their own source and actions", async () => {
    const shared = { serverName: "db", serverId: "db-1" };
    render(<AlertIncidentsSection {...actions} incidents={[
      incident("platform", { ...shared, ownedByPlatform: true }),
      incident("other", { ...shared, serverId: "db-2" }),
      incident("offline", { ...shared, metric: "server_offline" }),
      incident("team", { ...shared, ruleName: "quota", ruleTeamName: "Night shift" }),
    ]} />);
    expect(screen.getAllByRole("heading", { name: "db · CPU 使用率" })).toHaveLength(2);
    expect(screen.getByRole("heading", { name: "db · 服务器离线" })).toBeVisible();
    expect(document.getElementById(incidentRowId("platform"))).toHaveTextContent(/平台规则.*cpu guard/);
    expect(document.getElementById(incidentRowId("team"))).toHaveTextContent(/客户规则 · Night shift.*quota/);
    await userEvent.click(screen.getAllByRole("button", { name: "确认" })[1]!);
    expect(actions.ackIncident).toHaveBeenCalledWith("team", "2026-11-01T00:00:00.000Z");
  });

  it("[F-21] says an open measurement incident has had no data since its server's last values, not a current reading", () => {
    render(<AlertIncidentsSection {...actions} incidents={[
      incident("silent", { serverId: "s1", dataStopped: { since: "2026-11-01T00:30:00.000Z" } }),
      incident("gone", { serverId: "s2", dataStopped: { since: null } }),
      incident("live", { serverId: "s3", dataStopped: null }),
    ]} />);
    expect(document.getElementById(incidentRowId("silent"))).toHaveTextContent(/这台服务器自 .+ 起没有数据：上面的数值是那时最后测到的，不是现在的读数。/);
    expect(document.getElementById(incidentRowId("gone"))).toHaveTextContent("这台服务器已经没有数据");
    expect(document.getElementById(incidentRowId("live"))).not.toHaveTextContent("没有数据");
  });

  // A development machine crossed the CPU rule again and again, and every opening was another message on a phone.
  it("says how often an incident opened within a day, and when its pushes were held back", () => {
    render(<AlertIncidentsSection {...actions} incidents={[
      incident("held", { serverId: "s1", openingsInDay: 5, pushesHeld: true }),
      incident("again", { serverId: "s2", openingsInDay: 2, pushesHeld: false }),
      incident("once", { serverId: "s3", openingsInDay: 1 }),
    ]} />);
    expect(document.getElementById(incidentRowId("held"))).toHaveTextContent("24 小时内第 5 次 · 这一次没有推送到邮件、Telegram、微信和 QQ，只在站内提示");
    expect(document.getElementById(incidentRowId("again"))).toHaveTextContent("24 小时内第 2 次");
    expect(document.getElementById(incidentRowId("again"))).not.toHaveTextContent("没有推送");
    expect(document.getElementById(incidentRowId("once"))).not.toHaveTextContent("24 小时内");
    // Its value carries the unit, as the message on the phone does.
    expect(document.getElementById(incidentRowId("once"))).toHaveTextContent("触发值 97%，触发条件 ≥ 90%");
  });

  describe("S4-P2-1: an incident of a platform rule", () => {
    it("shows “managed by platform” where the acknowledge button could only answer “not found”", async () => {
      render(<AlertIncidentsSection {...actions} incidents={[
        incident("own"),
        incident("platform", { canAcknowledge: false, ownedByPlatform: true }),
      ]} />);

      expect(screen.getAllByRole("button", { name: "确认" })).toHaveLength(1);
      const badge = screen.getByText("由平台处理");
      expect(badge).toHaveAttribute("title", expect.stringContaining("由平台管理员确认和处理"));
      await userEvent.click(screen.getByRole("button", { name: "确认" }));
      expect(actions.ackIncident).toHaveBeenCalledWith("own", "2026-11-01T00:00:00.000Z");
    });

    it("treats a list without the field (an older answer) as acknowledgeable", () => {
      render(<AlertIncidentsSection {...actions} incidents={[incident("old", { canAcknowledge: undefined })]} />);
      expect(screen.getByRole("button", { name: "确认" })).toBeInTheDocument();
    });
  });

  describe("S4-P2-2: the incident a notification linked to", () => {
    it("marks and scrolls to the linked incident", () => {
      render(<AlertIncidentsSection {...actions} incidents={[incident("a"), incident("b")]} focusIncidentId="b" />);
      const row = document.getElementById(incidentRowId("b"))!;
      expect(row).toHaveAttribute("aria-current", "true");
      expect(document.getElementById(incidentRowId("a"))).not.toHaveAttribute("aria-current");
      expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("incident-focus-notice")).not.toBeInTheDocument();
    });

    it("opens the list far enough to show a linked incident below the first twenty", () => {
      const many = Array.from({ length: 25 }, (_, index) => incident(`i${index}`));
      render(<AlertIncidentsSection {...actions} incidents={many} focusIncidentId="i23" />);
      expect(document.getElementById(incidentRowId("i23"))).toHaveAttribute("aria-current", "true");
      expect(screen.queryByRole("button", { name: /显示全部/ })).not.toBeInTheDocument();
    });

    it("opens the linked closed record with the handoff details and no live actions", () => {
      render(<AlertIncidentsSection {...actions} focusIncidentId="gone" incidents={[
        incident("a"),
        incident("gone", { status: "RESOLVED", serverName: "db-01", resolvedAt: "2026-11-02T03:04:00.000Z",
          closureCause: "manual", acknowledgedAt: "2026-11-01T00:10:00Z",
          acknowledgedBy: { id: "op", username: "on-call", displayName: null } }),
      ]} />);
      const row = document.getElementById(incidentRowId("gone"))!;
      expect(row).toHaveAttribute("aria-current", "true");
      expect(row).toHaveTextContent("触发值 97");
      expect(row).toHaveTextContent("确认人：on-call");
      expect(row).toHaveTextContent(/创建于 .*确认于 .*关闭于 .*手动关闭，未验证恢复/);
      expect(row).not.toHaveTextContent("已恢复");
      expect(screen.queryByRole("button", { name: "确认" })).toBeNull();
      expect(Element.prototype.scrollIntoView).toHaveBeenCalledOnce();
    });

    it("calls only a sampled recovery recovered", async () => {
      const change = vi.fn();
      render(<AlertIncidentsSection {...actions} closed onStatusChange={change} incidents={[
        incident("measured", { status: "RESOLVED", closureCause: "sample" }),
        incident("other", { status: "RESOLVED" }),
      ]} />);
      expect(screen.getAllByText(/采样确认已恢复/)).toHaveLength(1);
      expect(document.getElementById(incidentRowId("other"))).not.toHaveTextContent("已恢复");
      await userEvent.click(screen.getByRole("button", { name: "未关闭" }));
      expect(change).toHaveBeenCalledWith("ACTIVE");
    });

    it("says when the linked incident is not in the list at all, and lets the notice be closed", async () => {
      render(<AlertIncidentsSection {...actions} incidents={[incident("a")]} focusIncidentId="unknown" />);
      expect(screen.getByTestId("incident-focus-notice")).toHaveTextContent("未找到通知中的告警事件");
      await userEvent.click(screen.getByRole("button", { name: "关闭" }));
      expect(screen.queryByTestId("incident-focus-notice")).not.toBeInTheDocument();
    });

    it("does not call an incident missing before the list has been read", () => {
      render(<AlertIncidentsSection {...actions} incidents={[]} incidentsLoaded={false} focusIncidentId="a" />);
      expect(screen.queryByTestId("incident-focus-notice")).not.toBeInTheDocument();
    });
  });

  it("stops reporting unsent channels once the incident is acknowledged", () => {
    const pending = { pendingNotifyChannels: ["email"], nextNotifyAt: null };
    render(<AlertIncidentsSection {...actions} incidents={[
      incident("open", pending),
      incident("acked", { ...pending, status: "ACKNOWLEDGED" }),
    ]} />);
    expect(screen.getAllByText(/已停止重试/)).toHaveLength(1);
  });
});
