import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { DashboardPreferenceClient } from "../dashboard-preference-client";

vi.mock("@/lib/i18n/use-locale", () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: "zh" as const,
    setLocale: () => {},
    translations: {},
  }),
}));

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), put: vi.fn() } }));

const getMock = vi.mocked(api.get);

function renderDashboardPreferenceClient() {
  render(
    <DashboardPreferenceClient>
      <section data-dashboard-widget="server-status">服务器状态</section>
      <section data-dashboard-widget="quick-links">快捷入口</section>
      <section data-dashboard-widget="analytics">数据趋势</section>
      <section data-dashboard-widget="audit-log">最近操作日志</section>
    </DashboardPreferenceClient>,
  );
}

describe("DashboardPreferenceClient", () => {
  beforeEach(() => {
    getMock.mockReset();
    vi.mocked(api.put).mockReset();
    window.localStorage.clear();
    getMock.mockResolvedValue({
      defaultPage: "/",
      dashboardWidgets: ["server-status", "quick-links", "analytics", "audit-log"],
      notificationsEnabled: true,
      notificationSound: true,
      autoRefreshInterval: 30,
    });
  });

  it("renders all dashboard widgets by default", async () => {
    renderDashboardPreferenceClient();

    expect(screen.getByText("服务器状态")).toBeInTheDocument();
    expect(screen.getByText("快捷入口")).toBeInTheDocument();
    expect(screen.getByText("数据趋势")).toBeInTheDocument();
    expect(screen.getByText("最近操作日志")).toBeInTheDocument();
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/preferences", { signal: expect.any(AbortSignal) }));
    // Saved order is applied via CSS `order` even outside edit mode; the key
    // invariant for "all widgets by default" is that nothing is display:none.
    expect(document.querySelector("style")?.textContent ?? "").not.toContain("display:none");
  });

  it("surfaces preference load failures while keeping dashboard widgets usable", async () => {
    getMock.mockRejectedValueOnce(new Error("network unavailable"));
    renderDashboardPreferenceClient();

    expect(await screen.findByRole("alert")).toHaveTextContent("network unavailable");
    expect(screen.getByText("服务器状态")).toBeVisible();
  });

  it("applies local dashboard widget preferences before the server round trip", () => {
    getMock.mockImplementation(() => new Promise(() => {}));
    window.localStorage.setItem("vps-preferences", JSON.stringify({ dashboardWidgets: ["quick-links"] }));

    renderDashboardPreferenceClient();

    expect(document.querySelector("style")?.textContent).toContain('[data-dashboard-widget="server-status"]{display:none}');
    expect(document.querySelector("style")?.textContent).toContain('[data-dashboard-widget="analytics"]{display:none}');
    expect(document.querySelector("style")?.textContent).toContain('[data-dashboard-widget="audit-log"]{display:none}');
  });

  it("enters edit mode, toggles widget visibility, and writes the order on done", async () => {
    getMock.mockResolvedValue({
      defaultPage: "/",
      dashboardWidgets: ["server-status", "quick-links", "analytics", "audit-log"],
      notificationsEnabled: true,
      notificationSound: true,
      autoRefreshInterval: 30,
    });

    renderDashboardPreferenceClient();
    // Wait for the server preferences to be applied (otherwise we might race the
    // initial useEffect-driven load).
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/preferences", { signal: expect.any(AbortSignal) }));

    // Enter edit mode via the toolbar's edit button.
    fireEvent.click(screen.getByRole("button", { name: "dashboard.customize-edit" }));

    // Edit-mode toolbar is up: drag-tip + per-widget toggles + reset + done.
    expect(screen.getByTestId("toggle-widget-server-status")).toBeInTheDocument();
    expect(screen.getByTestId("customize-done")).toBeInTheDocument();

    // Hide analytics.
    fireEvent.click(screen.getByTestId("toggle-widget-analytics"));

    // Hit done: PUT /api/preferences should be called with the visible order
    // (analytics filtered out).
    fireEvent.click(screen.getByTestId("customize-done"));

    await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/preferences", {
      dashboardWidgets: ["server-status", "quick-links", "audit-log"],
    }));
  });

  it("leaves a click on a widget to the widget", async () => {
    // A click anywhere on a card opened a "detail" dialog holding a copy of the card: also after selecting
    // text in it, with buttons that did nothing and every id on the page twice.
    render(
      <DashboardPreferenceClient>
        <section data-dashboard-widget="quick-links">
          快捷入口 <a href="/servers" onClick={(event) => event.preventDefault()}>服务器</a> <button type="button">刷新</button>
        </section>
      </DashboardPreferenceClient>,
    );
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/preferences", { signal: expect.any(AbortSignal) }));

    fireEvent.click(screen.getByText(/快捷入口/));
    fireEvent.click(screen.getByRole("link", { name: "服务器" }));
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("reorders with the move buttons, for a keyboard or a touch screen", async () => {
    // Dragging was the only way to reorder: it needs a mouse.
    renderDashboardPreferenceClient();
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/preferences", { signal: expect.any(AbortSignal) }));
    fireEvent.click(screen.getByRole("button", { name: "dashboard.customize-edit" }));

    const rows = () => screen.getAllByRole("listitem").map((row) => row.getAttribute("data-widget-row"));
    expect(rows()).toEqual(["server-status", "quick-links", "analytics", "audit-log"]);
    // The ends cannot move past the ends.
    expect(screen.getByTestId("move-up-server-status")).toBeDisabled();
    expect(screen.getByTestId("move-down-audit-log")).toBeDisabled();

    fireEvent.click(screen.getByTestId("move-up-analytics"));
    expect(rows()).toEqual(["server-status", "analytics", "quick-links", "audit-log"]);
    fireEvent.click(screen.getByTestId("move-down-server-status"));
    expect(rows()).toEqual(["analytics", "server-status", "quick-links", "audit-log"]);
    // The cards follow at once.
    expect(document.querySelector("style")?.textContent).toContain('[data-dashboard-widget="analytics"]{order:0}');

    fireEvent.click(screen.getByTestId("customize-done"));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/preferences", {
      dashboardWidgets: ["analytics", "server-status", "quick-links", "audit-log"],
    }));
  });

  it("reset restores the default widget order in edit mode", async () => {
    getMock.mockResolvedValue({
      defaultPage: "/",
      dashboardWidgets: ["quick-links", "server-status"], // user-prefs from server
      notificationsEnabled: true,
      notificationSound: true,
      autoRefreshInterval: 30,
    });

    renderDashboardPreferenceClient();
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/preferences", { signal: expect.any(AbortSignal) }));

    // Enter edit mode.
    fireEvent.click(screen.getByRole("button", { name: "dashboard.customize-edit" }));

    // Hit reset.
    fireEvent.click(screen.getByRole("button", { name: "dashboard.customize-reset" }));

    // Now click done — PUT body should reflect the default order (DASHBOARD_WIDGET_IDS).
    fireEvent.click(screen.getByTestId("customize-done"));

    await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/preferences", {
      dashboardWidgets: ["server-status", "quick-links", "analytics", "audit-log"],
    }));
  });

  // admin 在系统设置关闭拖拽重排时, 整个 toolbar 都不渲染
  it("hides the customize toolbar entirely when dragReorderEnabled=false", async () => {
    getMock.mockResolvedValue({
      defaultPage: "/",
      dashboardWidgets: ["server-status", "quick-links", "analytics", "audit-log"],
      notificationsEnabled: true,
      notificationSound: true,
      autoRefreshInterval: 30,
    });

    render(
      <DashboardPreferenceClient dragReorderEnabled={false}>
        <section data-dashboard-widget="server-status">服务器状态</section>
        <section data-dashboard-widget="quick-links">快捷入口</section>
        <section data-dashboard-widget="analytics">数据趋势</section>
        <section data-dashboard-widget="audit-log">最近操作日志</section>
      </DashboardPreferenceClient>,
    );

    // 编辑入口、提示条、保存/完成按钮都不应该出现
    expect(screen.queryByRole("button", { name: "dashboard.customize-edit" })).not.toBeInTheDocument();
    expect(screen.queryByText("dashboard.customize-drag-tip")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "dashboard.customize-done" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "dashboard.customize-reset" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("customize-done")).not.toBeInTheDocument();

    // widget 内容本身依然渲染 (开关只控制编辑入口, 不影响 widget 可见)
    expect(screen.getByText("服务器状态")).toBeInTheDocument();
    expect(screen.getByText("快捷入口")).toBeInTheDocument();
    expect(screen.getByText("数据趋势")).toBeInTheDocument();
    expect(screen.getByText("最近操作日志")).toBeInTheDocument();

    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/preferences", { signal: expect.any(AbortSignal) }));
  });

  it("renders the customize toolbar by default (dragReorderEnabled defaults to true)", async () => {
    getMock.mockResolvedValue({
      defaultPage: "/",
      dashboardWidgets: ["server-status", "quick-links", "analytics", "audit-log"],
      notificationsEnabled: true,
      notificationSound: true,
      autoRefreshInterval: 30,
    });

    renderDashboardPreferenceClient();
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/preferences", { signal: expect.any(AbortSignal) }));

    // 默认 dragReorderEnabled=true, 编辑入口应当可见
    expect(screen.getByRole("button", { name: "dashboard.customize-edit" })).toBeInTheDocument();
  });

  it("re-shows a previously hidden widget without requiring full reset", async () => {
    getMock.mockResolvedValue({
      defaultPage: "/",
      // analytics is absent from the persisted visible list
      dashboardWidgets: ["server-status", "quick-links", "audit-log"],
      notificationsEnabled: true,
      notificationSound: true,
      autoRefreshInterval: 30,
    });

    renderDashboardPreferenceClient();
    // Wait for the fetched preference to be committed, not merely for the
    // request to start. Under a busy full-suite worker those are distinct ticks.
    await waitFor(() => {
      expect(document.querySelector("style")?.textContent).toContain(
        '[data-dashboard-widget="analytics"]{display:none}',
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "dashboard.customize-edit" }));

    // Enter edit: previously-hidden analytics is seeded as hidden (its switch is off).
    const analyticsToggle = screen.getByTestId("toggle-widget-analytics");
    expect(analyticsToggle).toHaveAttribute("aria-checked", "false");

    // Un-hide analytics and complete edit — PUT must restore it in the visible list.
    fireEvent.click(analyticsToggle);
    expect(analyticsToggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByTestId("customize-done"));

    await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/preferences", {
      dashboardWidgets: ["server-status", "quick-links", "audit-log", "analytics"],
    }));
  });

  it("restricts edit controls to availableWidgets while preserving unavailable widgets on save", async () => {
    getMock.mockResolvedValue({
      defaultPage: "/",
      dashboardWidgets: ["server-status", "quick-links", "analytics", "audit-log"],
      notificationsEnabled: true,
      notificationSound: true,
      autoRefreshInterval: 30,
    });

    render(
      <DashboardPreferenceClient availableWidgets={["quick-links", "analytics"]}>
        <section data-dashboard-widget="quick-links">快捷入口</section>
        <section data-dashboard-widget="analytics">数据趋势</section>
      </DashboardPreferenceClient>,
    );
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/preferences", { signal: expect.any(AbortSignal) }));

    fireEvent.click(screen.getByRole("button", { name: "dashboard.customize-edit" }));
    const rows = () => screen.getAllByRole("listitem").map((row) => row.getAttribute("data-widget-row"));
    expect(rows()).toEqual(["quick-links", "analytics"]);
    expect(screen.queryByTestId("toggle-widget-server-status")).not.toBeInTheDocument();
    expect(screen.queryByTestId("toggle-widget-audit-log")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("move-up-analytics"));
    expect(rows()).toEqual(["analytics", "quick-links"]);
    fireEvent.click(screen.getByTestId("customize-done"));

    await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/preferences", {
      dashboardWidgets: ["server-status", "analytics", "quick-links", "audit-log"],
    }));
  });

  it("drags within the visible subset and keeps an unavailable hidden widget hidden", async () => {
    getMock.mockResolvedValueOnce({ dashboardWidgets: ["analytics", "server-status", "quick-links"] });
    render(
      <DashboardPreferenceClient availableWidgets={["quick-links", "analytics"]}>
        <section data-dashboard-widget="quick-links">Links</section>
        <section data-dashboard-widget="analytics">Analytics</section>
      </DashboardPreferenceClient>,
    );
    await waitFor(() => expect(document.querySelector("style")?.textContent).toContain('[data-dashboard-widget="analytics"]{order:0}'));
    fireEvent.click(screen.getByRole("button", { name: "dashboard.customize-edit" }));
    const dataTransfer = { setData: vi.fn() };
    fireEvent.dragStart(screen.getByText("Links"), { dataTransfer });
    fireEvent.dragOver(screen.getByText("Analytics"), { dataTransfer });
    fireEvent.drop(screen.getByText("Analytics"), { dataTransfer });
    fireEvent.click(screen.getByTestId("customize-done"));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith("/api/preferences", {
      dashboardWidgets: ["quick-links", "server-status", "analytics"],
    }));
  });

  it("disables move controls when only one widget is available and hides completely when none are available", async () => {
    const { container, rerender } = render(
      <DashboardPreferenceClient availableWidgets={["quick-links"]}>
        <section data-dashboard-widget="quick-links">快捷入口</section>
      </DashboardPreferenceClient>,
    );
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/preferences", { signal: expect.any(AbortSignal) }));

    fireEvent.click(screen.getByRole("button", { name: "dashboard.customize-edit" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByTestId("move-up-quick-links")).toBeDisabled();
    expect(screen.getByTestId("move-down-quick-links")).toBeDisabled();
    expect(screen.getByTestId("toggle-widget-quick-links")).toHaveAttribute("aria-checked", "true");

    getMock.mockClear();
    rerender(<DashboardPreferenceClient availableWidgets={[]}>{null}</DashboardPreferenceClient>);
    expect(container).toBeEmptyDOMElement();
    expect(getMock).not.toHaveBeenCalled();
  });
});
