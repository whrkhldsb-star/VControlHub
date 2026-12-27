import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { I18nProvider } from "@/lib/i18n/provider";
import { summarizeSystemHealth, type SystemHealthCheck } from "@/lib/system-health/report";
import { checksByUrgency, SystemHealthClient } from "../system-health-client";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

vi.mock("../active-incidents-banner", () => ({
  ActiveIncidentsBanner: () => <div data-testid="incidents-banner" />,
}));

const systemHealth = {
  generatedAt: "2026-05-30T00:00:00.000Z",
  summary: { total: 2, healthy: 1, warning: 1, critical: 0, overall: "warning" as const },
  checks: [
    {
      id: "database",
      label: "数据库连接",
      status: "healthy" as const,
      message: "数据库可查询",
      messageCode: "healthy",
    },
    {
      id: "notification-settings",
      label: "通知渠道配置",
      status: "warning" as const,
      message: "Notification channels can be configured in system settings",
      messageCode: "warning",
    },
  ],
};

function withChecks(...checks: SystemHealthCheck[]) {
  return { ...systemHealth, checks, summary: summarizeSystemHealth(checks) };
}

function renderSystem(locale: "zh" | "en" = "zh") {
  return render(
    <I18nProvider initialLocale={locale}>
      <SystemHealthClient />
    </I18nProvider>,
  );
}

describe("SystemHealthClient (split health surface)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    vi.useRealTimers();
    vi.mocked(api.get).mockResolvedValue(systemHealth);
  });

  it("surfaces system-health load failures with a retry control", async () => {
    vi.mocked(api.get).mockRejectedValue(new Error("健康检查接口不可用"));
    render(
      <I18nProvider initialLocale="zh">
        <SystemHealthClient />
      </I18nProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("健康检查接口不可用");
    expect(screen.getByRole("button", { name: /重试|Retry/i })).toBeEnabled();
  });

  it.each([
    { summary: null },
    { summary: { ...systemHealth.summary, overall: "healthy" } },
    { checks: [null] },
    { checks: [{ ...systemHealth.checks[0], detail: { message: "internal" } }, systemHealth.checks[1]] },
    { checks: [{ ...systemHealth.checks[0], params: { count: {} } }, systemHealth.checks[1]] },
    { checks: [{ ...systemHealth.checks[0], status: "stopped" }, systemHealth.checks[1]] },
    { generatedAt: "invalid" },
    withChecks(),
  ])("keeps an incomplete report out of the summary and retries it (%#)", async partial => {
    vi.mocked(api.get).mockResolvedValueOnce({ ...systemHealth, ...partial });
    renderSystem();
    expect(await screen.findByRole("alert")).toHaveTextContent("加载健康状态失败");
    expect(screen.queryByText("当前整体正常")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试加载健康状态" }));
    expect(await screen.findByText("数据库连接")).toBeVisible();
  });

  it("translates Apache service state and shows the report text for newer checks", async () => {
    vi.mocked(api.get).mockResolvedValue(withChecks(
      { id: "apache2-service", label: "Proxy", status: "healthy", message: "OK", messageCode: "running", params: { unit: "apache2.service" } },
      { id: "new-component", label: "New component", status: "healthy", message: "Ready" },
    ));
    renderSystem("en");
    expect(await screen.findByText("apache2.service is running")).toBeVisible();
    expect(screen.getByText(/Apache reverse proxy/i)).toBeVisible();
    expect(screen.getByText("New component")).toBeVisible();
    expect(screen.getByText("Ready")).toBeVisible();
  });

  it("refreshes the system report manually while leaving fleet polling on the VPS surface", async () => {
    renderSystem();
    expect(await screen.findByText("通知渠道配置")).toBeInTheDocument();
    const refresh = screen.getByRole("button", { name: "刷新" });
    await waitFor(() => expect(refresh).toBeEnabled());
    vi.mocked(api.get).mockClear();
    fireEvent.click(refresh);
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/system-health", expect.anything()));
    expect(screen.queryByRole("button", { name: "切换健康状态自动刷新" })).not.toBeInTheDocument();
    expect(screen.queryByText("自动刷新")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /VPS|舰队|Fleet|状态/i })).toBeInTheDocument();
  });

  it("links to open incidents and names the available channels without assuming delivery", async () => {
    const check: SystemHealthCheck = { id: "notification-settings", label: "", message: "", status: "healthy", params: { channels: "email,telegram" } };
    vi.mocked(api.get).mockResolvedValue(withChecks(check));
    render(<I18nProvider initialLocale="zh"><SystemHealthClient /></I18nProvider>);
    expect(screen.getByRole("link", { name: "查看未关闭告警" })).toHaveAttribute("href", "/alert-rules#incidents");
    expect(await screen.findByText(/站内通知.*邮件.*Telegram/)).toBeVisible();
    vi.mocked(api.get).mockResolvedValue(withChecks({ ...check, status: "warning", params: undefined }));
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText(/离开控制台/)).toHaveTextContent("站内通知");
    expect(screen.queryByText(/不会通知到任何人/)).toBeNull();
  });

  it("loads system-health through the system-health API only", async () => {
    render(
      <I18nProvider initialLocale="zh">
        <SystemHealthClient />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith("/api/system-health", expect.anything());
    });
    expect(api.get).not.toHaveBeenCalledWith("/api/health", expect.anything());
    expect(await screen.findByText(/2 项检查|2 checks/)).toBeInTheDocument();
  });

  it("does not start an auto-refresh interval on the system surface", async () => {
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 60 }));
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    renderSystem();
    expect(await screen.findByText("通知渠道配置")).toBeInTheDocument();
    expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 60_000);
    expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 30_000);
  });

  it("keeps fleet navigation and manual refresh in the shared toolbar", async () => {
    renderSystem();
    expect(await screen.findByText("通知渠道配置")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /审计|Audit/i })).toBeInTheDocument();
    const vpsLink = screen.getByRole("link", { name: /VPS|舰队|Fleet|状态/i });
    expect(vpsLink.closest("[data-toolbar]")).toContainElement(screen.getByRole("button", { name: "刷新" }));
  });

  it("localizes system self-check in English", async () => {
    renderSystem("en");
    expect(await screen.findByText("2 checks · 1 healthy · 1 warning · 0 critical")).toBeInTheDocument();
    expect(screen.getByText("System self-check")).toBeInTheDocument();
    expect(screen.getByText("Database connection")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh health status" })).not.toBeInTheDocument();
    expect(screen.queryByText("系统自检")).not.toBeInTheDocument();
  });

  it("does not render per-VPS fleet hostnames on the system surface", async () => {
    renderSystem();
    expect(await screen.findByText("通知渠道配置")).toBeInTheDocument();
    expect(screen.queryByText("HK Prod")).not.toBeInTheDocument();
    expect(screen.queryByText("服务器总数")).not.toBeInTheDocument();
  });

  it("lists the checks that found a problem first, worst first, each group in its own order", () => {
    const checks = [
      { id: "db", status: "healthy" },
      { id: "channels", status: "warning" },
      { id: "dirs", status: "healthy" },
      { id: "disk", status: "critical" },
      { id: "next", status: "warning" },
    ];
    expect(checksByUrgency(checks).map((check) => check.id)).toEqual(["disk", "channels", "next", "db", "dirs"]);
    expect(checks.map((check) => check.id)).toEqual(["db", "channels", "dirs", "disk", "next"]);
  });
});
