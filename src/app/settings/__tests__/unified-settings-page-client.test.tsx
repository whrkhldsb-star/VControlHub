import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { UnifiedSettingsPageClient } from "../unified-settings-page-client";
import { renderWithI18n as renderWithLocale } from "@/lib/i18n/__tests__/test-helpers";

const render = (ui: React.ReactElement) => renderWithLocale(ui, { locale: "zh" });

const refreshMock = vi.fn();

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), patch: vi.fn(), put: vi.fn() } }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }),
  usePathname: () => "/settings",
}));

import { api } from "@/lib/http/api-client";

const runtimeDefaults = {
  "runtime.commandExecutionTimeoutMs": "300000",
  "runtime.commandOutputLimitBytes": "262144",
  "runtime.commandStaleRunningAfterMs": "600000",
  "runtime.commandExecutionHeartbeatMs": "60000",
  "runtime.commandReconcileIntervalMs": "60000",
  "runtime.sftpSyncDirectoryTimeoutMs": "60000",
  "runtime.sshWsHeartbeatIntervalMs": "25000",
  "runtime.sshIdleTimeoutSec": "0",
  "runtime.operationTaskListLimit": "100",
  "runtime.aiProviderListLimit": "100",
  "runtime.aiConversationListLimit": "200",
};

const serverPrefs = {
  defaultPage: "/",
  dashboardWidgets: ["quick-links", "analytics", "audit-log"],
  notificationsEnabled: true,
  notificationSound: true,
  autoRefreshInterval: 30,
  autoProbeEnabled: true,
  autoProbeIntervalSec: 60,
};

describe("UnifiedSettingsPageClient", () => {
  it("keeps restricted bookmarks on personal preferences", async () => {
    window.history.replaceState(null, "", "#runtime");
    render(<UnifiedSettingsPageClient settings={{}} canManage={false} />);
    expect(await screen.findByRole("combobox", { name: "默认页面" }, { timeout: 5_000 })).toBeVisible();
    // Personal preferences are the whole page: no tab bar of one tab.
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("平台名称")).not.toBeInTheDocument();
  });

  it("draws no tab bar or tab panel when personal preferences are the only tab", async () => {
    // A bar with one selected tab, and a panel named after it, for an account that has nothing else to choose.
    const { container } = render(<UnifiedSettingsPageClient settings={{}} canManage={false} />);
    expect(await screen.findByRole("combobox", { name: "默认页面" })).toBeVisible();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument();
    expect(container.querySelector("[aria-labelledby$='-tab']")).toBeNull();
    expect(container.querySelector("[id$='-panel']")).not.toHaveAttribute("tabindex");
  });

  it("keeps the tab bar and its panel for an administrator", () => {
    render(<UnifiedSettingsPageClient settings={{ ...runtimeDefaults }} canManage />);
    expect(screen.getByRole("tablist")).toBeInTheDocument();
    const panel = screen.getByRole("tabpanel");
    expect(panel).toHaveAttribute("aria-labelledby", screen.getByRole("tab", { name: /个人偏好/ }).id);
    expect(panel).toHaveAttribute("tabindex", "0");
  });

  it("says why an administrator section opened personal preferences instead", async () => {
    window.history.replaceState(null, "", "#smtp");
    try {
      render(<UnifiedSettingsPageClient settings={{}} canManage={false} />);
      expect(await screen.findByText("该部分仅管理员可以修改")).toBeInTheDocument();
      expect(await screen.findByRole("combobox", { name: "默认页面" })).toBeVisible();
    } finally {
      window.history.replaceState({}, "", "/settings");
    }
  });

  it("drops the notice about an administrator section once a tab is chosen", async () => {
    // It stayed above every section the person opened afterwards, as if each one were the refused address.
    window.history.replaceState(null, "", "#approval-overrides");
    try {
      render(<UnifiedSettingsPageClient settings={{ ...runtimeDefaults }} canManage />);
      expect(await screen.findByText("该部分仅管理员可以修改")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("tab", { name: /平台与外观/ }));
      expect(screen.queryByText("该部分仅管理员可以修改")).not.toBeInTheDocument();
      // A later address is answered as before.
      act(() => {
        window.history.replaceState(null, "", "#approval-overrides");
        window.dispatchEvent(new Event("hashchange"));
      });
      expect(await screen.findByText("该部分仅管理员可以修改")).toBeInTheDocument();
    } finally {
      window.history.replaceState({}, "", "/settings");
    }
  });

  it("opens the offsite backup section from its address", async () => {
    window.history.replaceState({}, "", "/settings#offsite");
    try {
      render(<UnifiedSettingsPageClient settings={{ "platform.name": "VControlHub", "platform.logo": "", ...runtimeDefaults }} canManage />);
      await waitFor(() => expect(screen.getByRole("tab", { name: /存储与备份/ })).toHaveAttribute("aria-selected", "true"));
      // The section's card is brought into view once the tab's sections are there.
      await act(vi.dynamicImportSettled);
      await waitFor(() => expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(document.getElementById("offsite")));
    } finally {
      window.history.replaceState({}, "", "/settings");
    }
  });

  it("renders approval settings from their bookmark and locks platform AI controls without the grant", async () => {
    window.history.replaceState({}, "", "/settings#commandApproval");
    try {
      renderWithLocale(<UnifiedSettingsPageClient settings={{}} canManage />, { locale: "en" });
      // The tab shell renders before the dynamically imported settings fields.
      await act(vi.dynamicImportSettled);
      expect(await screen.findByRole("combobox", { name: /Direct command approval/ })).toBeEnabled();
      expect(screen.getByRole("combobox", { name: /Maximum AI automation mode/ })).toBeDisabled();
      expect(screen.getByRole("combobox", { name: /Allow critical actions in full auto/ })).toBeDisabled();
    } finally {
      window.history.replaceState({}, "", "/settings");
    }
  });

  it("opens a tab from its own name as an address", async () => {
    window.history.replaceState({}, "", "/settings#notifications");
    try {
      render(<UnifiedSettingsPageClient settings={{ "platform.name": "VControlHub", "platform.logo": "", ...runtimeDefaults }} canManage />);
      await waitFor(() => expect(screen.getByRole("tab", { name: /通知与集成/ })).toHaveAttribute("aria-selected", "true"));
      await act(vi.dynamicImportSettled);
      await waitFor(() => expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(document.getElementById("smtp")));
    } finally {
      window.history.replaceState({}, "", "/settings");
    }
  });

  it("routes the retired workspace bookmark to personal preferences", async () => {
    window.history.replaceState(null, "", "#team-workspaces");
    render(<UnifiedSettingsPageClient settings={{}} canManage={false} />);
    expect(await screen.findByRole("combobox", { name: "默认页面" })).toBeVisible();
    expect(screen.queryByRole("tab", { name: /团队与权限/ })).not.toBeInTheDocument();
  });

  it("opens the navigation card on the platform tab and keeps its draft across tabs", async () => {
    window.history.replaceState(null, "", "#navigation");
    render(<UnifiedSettingsPageClient settings={{}} canManage isPlatformAdmin />);
    await act(vi.dynamicImportSettled);
    expect(screen.getByRole("tab", { name: /平台与外观/ })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(await screen.findByRole("checkbox", { name: "显示媒体库" }));
    fireEvent.click(screen.getByRole("tab", { name: /个人偏好/ }));
    fireEvent.click(screen.getByRole("tab", { name: /平台与外观/ }));
    expect(screen.getByRole("checkbox", { name: "显示媒体库" })).not.toBeChecked();
  });

  it("preserves unsaved platform fields and router history across tab changes", async () => {
    window.history.replaceState({ marker: "router" }, "", "#platform");
    render(<UnifiedSettingsPageClient settings={{ "platform.name": "Original", ...runtimeDefaults }} canManage />);
    await act(vi.dynamicImportSettled);
    const input = await screen.findByLabelText("平台名称");
    fireEvent.change(input, { target: { value: "Unsaved draft" } });
    fireEvent.click(screen.getByRole("tab", { name: /个人偏好/ }));
    fireEvent.click(screen.getByRole("tab", { name: /平台与外观/ }));
    expect(screen.getByLabelText("平台名称")).toHaveValue("Unsaved draft");
    // The router's own state stays; the unsaved draft only adds the Back guard's marker on top of it.
    expect(window.history.state).toMatchObject({ marker: "router" });
    expect(api.patch).not.toHaveBeenCalledWith("/api/settings", expect.anything());
  });

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    vi.mocked(api.get).mockReset();
    vi.mocked(api.put).mockReset();
    vi.mocked(api.patch).mockReset();
    refreshMock.mockReset();
    localStorage.clear();
    // Clear any leftover hash from previous tests
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", window.location.pathname);
    }
    vi.useRealTimers();
    vi.mocked(api.get).mockImplementation(async url => url === "/api/preferences" ? serverPrefs : {});
    vi.mocked(api.put).mockResolvedValue(serverPrefs);
    vi.mocked(api.patch).mockResolvedValue({ success: true });
  });

  it("renders tabbed settings page with personal preferences visible by default", async () => {
    render(
      <UnifiedSettingsPageClient
        settings={{ "platform.name": "VControlHub", "platform.logo": "", ...runtimeDefaults }}
        canManage
      />,
    );

    // Page header
    expect(screen.getByRole("heading", { name: "设置" })).toBeInTheDocument();
    expect(screen.getByText("个人偏好和平台级配置都在这里管理。自己的密码、两步验证和登录会话在账户安全页面修改。"))
      .toBeInTheDocument();

    // Tab bar with the eight categories (customers are managed on /customers)
    for (const name of [/个人偏好/, /平台与外观/, /安全策略/, /通知与集成/, /运维与执行/, /存储与备份/, /监控与数据/, /AI/]) {
      expect(screen.getByRole("tab", { name })).toBeInTheDocument();
    }
    expect(screen.getAllByRole("tab")).toHaveLength(8);

    // Personal preferences content is visible by default
    expect(await screen.findByRole("combobox", { name: "默认页面" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "启用通知" })).toBeInTheDocument();
  });

  it("keeps preference saves separate from platform setting saves across tabs", async () => {
    const user = userEvent.setup();
    render(
      <UnifiedSettingsPageClient
        settings={{ "platform.name": "旧名称", "platform.logo": "", ...runtimeDefaults }}
        canManage
      />,
    );

    // ── Tab 1: Personal preferences ──
    await user.selectOptions(await screen.findByRole("combobox", { name: "默认页面" }), "/servers");
    expect(await screen.findByRole("status")).toHaveTextContent("设置已保存");
    expect(api.put).toHaveBeenCalledWith("/api/preferences", expect.objectContaining({ defaultPage: "/servers" }));

    // ── Tab 2: Platform & appearance (contains platform info) ──
    await user.click(screen.getByRole("tab", { name: /平台与外观/ }));
    await act(vi.dynamicImportSettled);

    const input = await screen.findByLabelText("平台名称");
    await user.clear(input);
    await user.type(input, "新平台名称");
    const platformSection = screen.getByRole("heading", { name: /平台信息/ }).closest("section");
    await user.click(within(platformSection!).getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith("/api/settings", { "platform.name": "新平台名称" });
    });
  });

  it("shows non-admin operators their personal preferences without system setting edit controls", async () => {
    render(
      <UnifiedSettingsPageClient
        settings={{}}
        canManage={false}
      />,
    );

    // Personal preferences are visible
    expect(await screen.findByRole("combobox", { name: "默认页面" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "启用通知" })).toBeInTheDocument();

    // Non-admin users only see personal settings; system-setting tabs are hidden.
    expect(screen.queryByRole("tab", { name: /安全策略/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("平台名称")).not.toBeInTheDocument();

    // Personal tab still has content
    expect(screen.getByText("个性化设置")).toBeInTheDocument();
  });

  it("switches tabs without counting their sections or repeating what they hold", async () => {
    render(
      <UnifiedSettingsPageClient
        settings={{ "platform.name": "VControlHub", "platform.logo": "", ...runtimeDefaults }}
        canManage
      />,
    );

    const personalTab = screen.getByRole("tab", { name: /个人偏好/ });
    const securityTab = screen.getByRole("tab", { name: /安全策略/ });
    const notificationsTab = screen.getByRole("tab", { name: /通知与集成/ });
    const advancedTab = screen.getByRole("tab", { name: /运维与执行/ });

    expect(personalTab).toHaveAttribute("aria-selected", "true");
    expect(securityTab).toHaveAttribute("aria-selected", "false");

    // No count on a tab: it read as unread items. No line under the strip either: the cards say what they hold.
    expect(personalTab).not.toHaveTextContent(/\d/);
    expect(screen.queryByText("默认页面、仪表盘组件、通知、刷新")).not.toBeInTheDocument();

    // Switch to notifications tab
    await userEvent.click(notificationsTab);
    expect(notificationsTab).toHaveAttribute("aria-selected", "true");
    expect(personalTab).toHaveAttribute("aria-selected", "false");

    // Switch to advanced tab
    await userEvent.click(advancedTab);
    expect(advancedTab).toHaveAttribute("aria-selected", "true");
  });

  it("counts every personal section and opens each one from its address", async () => {
    // The ids were listed by hand, one short: /settings#preferences-rdp-probe opened the default section.
    window.history.replaceState({}, "", "/settings#preferences-rdp-probe");
    try {
      render(<UnifiedSettingsPageClient settings={{ "platform.name": "VControlHub", "platform.logo": "", ...runtimeDefaults }} canManage />);
      const personalTab = screen.getByRole("tab", { name: /个人偏好/ });
      await waitFor(() => expect(personalTab).toHaveAttribute("aria-selected", "true"));
      await screen.findByRole("combobox", { name: "默认页面" });
      for (const id of ["preferences-default-page", "preferences-auto-refresh", "preferences-dashboard-widgets", "preferences-notifications", "preferences-auto-probe", "preferences-rdp-probe"]) {
        expect(document.getElementById(id), id).toHaveAttribute("data-card");
      }
      await waitFor(() => expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(document.getElementById("preferences-rdp-probe")));
    } finally {
      window.history.replaceState({}, "", "/settings");
    }
  });
});
