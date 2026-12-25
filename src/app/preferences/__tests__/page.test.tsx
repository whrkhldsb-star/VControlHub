import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import PreferencesPageClient, { PreferencesSettingsContent } from "../preferences-page-client";
import { api } from "@/lib/http/api-client";
import { I18nProvider } from "@/lib/i18n/provider";
import { ToastProvider } from "@/components/toast-provider";

vi.mock("@/components/page-shell", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/page-shell")>()),
  PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ eyebrow, title, description, children }: { eyebrow?: React.ReactNode; title?: React.ReactNode; description?: React.ReactNode; children?: React.ReactNode }) => (
    <div>
      {eyebrow ? <p>{eyebrow}</p> : null}
      <h1>{title}</h1>
      {description ? <p>{description}</p> : null}
      {children}
    </div>
  ),
}));

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), put: vi.fn() } }));

// The root layout's providers: a save says so by toast.
function wrap(ui: React.ReactElement) {
  return <I18nProvider initialLocale="zh"><ToastProvider>{ui}</ToastProvider></I18nProvider>;
}

const serverPrefs = {
  defaultPage: "/",
  dashboardWidgets: ["quick-links", "analytics", "audit-log"],
  notificationsEnabled: true,
  notificationSound: true,
  autoRefreshInterval: 30,
};

describe("PreferencesPage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(api.get).mockReset();
    vi.mocked(api.put).mockReset();
    localStorage.clear();
    vi.useRealTimers();
    vi.mocked(api.get).mockResolvedValue(serverPrefs);
    vi.mocked(api.put).mockResolvedValue(serverPrefs);
  });

  it("surfaces preference load failures instead of silently showing defaults", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error("偏好接口不可用"));

    render(wrap(<PreferencesPageClient />));

    expect(await screen.findByRole("alert")).toHaveTextContent("偏好接口不可用");
    expect(screen.getByRole("button", { name: "仪表盘" })).toBeInTheDocument();
  });

  it("reads the preferences again from the load failure notice", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockRejectedValueOnce(new Error("偏好接口不可用")).mockResolvedValueOnce({ ...serverPrefs, defaultPage: "/servers" });

    render(wrap(<PreferencesPageClient />));

    const alert = await screen.findByRole("alert");
    await user.click(within(alert).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "服务器" })).toHaveAttribute("aria-pressed", "true"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says a refused save in one place, in the page language, and keeps the list where it was", async () => {
    // The refusal and the confirmation were a notice at the top of the list, out of sight under the last sections.
    const user = userEvent.setup();
    vi.mocked(api.put).mockRejectedValueOnce(new Error(""));

    render(wrap(<PreferencesPageClient />));
    await user.click(await screen.findByRole("button", { name: "服务器" }));

    const alerts = await screen.findAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("偏好设置保存失败");
    expect(screen.getByRole("button", { name: "仪表盘" })).toHaveAttribute("aria-pressed", "true");
  });

  it("applies saved local preferences before the server round trip", () => {
    vi.mocked(api.get).mockImplementation(() => new Promise(() => {}));
    localStorage.setItem(
      "vps-preferences",
      JSON.stringify({
        defaultPage: "/files",
        dashboardWidgets: ["server-status"],
        notificationsEnabled: true,
        notificationSound: false,
        autoRefreshInterval: 0,
      }),
    );

    render(wrap(<PreferencesPageClient />));

    expect(screen.getByRole("button", { name: "文件管理" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("switch", { name: "服务器状态" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("switch", { name: "快捷入口" })).toHaveAttribute("aria-checked", "false");
  });

  it("renders dashboard widget toggles as accessible switches", async () => {
    render(wrap(<PreferencesPageClient />));

    expect(await screen.findByRole("switch", { name: "服务器状态" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("switch", { name: "快捷入口" })).toHaveAttribute("aria-checked", "true");
  });

  it("does not render preference switches that are not consumed by the app", async () => {
    render(wrap(<PreferencesPageClient />));

    expect(await screen.findByRole("button", { name: "仪表盘" })).toBeInTheDocument();
    expect(screen.queryByText("紧凑模式")).not.toBeInTheDocument();
    expect(screen.queryByText("侧边栏默认收起")).not.toBeInTheDocument();
  });

  it("only offers landing pages granted to the signed-in user", async () => {
    render(wrap(<PreferencesSettingsContent defaultPageOptions={["/", "/servers"]} />));

    expect(await screen.findByRole("button", { name: "仪表盘" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "服务器" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "文件管理" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Docker 管理" })).not.toBeInTheDocument();
  });

  it("does not publish local preference side effects until the server save succeeds", async () => {
    const user = userEvent.setup();
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    vi.mocked(api.put).mockRejectedValueOnce(new Error("偏好设置保存失败"));

    render(wrap(<PreferencesPageClient />));

    expect(await screen.findByRole("button", { name: "服务器" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "服务器" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("偏好设置保存失败");
    expect(JSON.parse(localStorage.getItem("vps-preferences") || "{}").defaultPage).toBe("/");
    expect(dispatchSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "vps-preferences-updated" }));
  });

  it("ignores a stale initial load response after the user saves newer preferences", async () => {
    const user = userEvent.setup();
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    localStorage.setItem(
      "vps-preferences",
      JSON.stringify({
        defaultPage: "/files",
        dashboardWidgets: ["server-status"],
        notificationsEnabled: true,
        notificationSound: false,
        autoRefreshInterval: 0,
      }),
    );
    let resolveInitialLoad: ((value: typeof serverPrefs) => void) | undefined;
    vi.mocked(api.get).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInitialLoad = resolve as (value: typeof serverPrefs) => void;
        }),
    );
    vi.mocked(api.put).mockResolvedValueOnce({ ...serverPrefs, defaultPage: "/servers" });

    render(wrap(<PreferencesPageClient />));

    expect(screen.getByRole("button", { name: "文件管理" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "服务器" }));
    expect(await screen.findByRole("status")).toHaveTextContent("设置已保存");

    resolveInitialLoad?.(serverPrefs);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "服务器" })).toHaveAttribute("aria-pressed", "true");
    });
    expect(screen.getByRole("button", { name: "仪表盘" })).toHaveAttribute("aria-pressed", "false");
    expect(JSON.parse(localStorage.getItem("vps-preferences") || "{}").defaultPage).toBe("/servers");
    expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "vps-preferences-updated" }));
  });

  it("publishes preference updates after the server save confirms them", async () => {
    const user = userEvent.setup();
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    vi.mocked(api.put).mockResolvedValueOnce({ ...serverPrefs, defaultPage: "/servers" });

    render(wrap(<PreferencesPageClient />));

    expect(await screen.findByRole("button", { name: "服务器" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "服务器" }));

    expect(await screen.findByRole("status")).toHaveTextContent("设置已保存");
    expect(api.put).toHaveBeenCalledWith("/api/preferences", { defaultPage: "/servers" });
    expect(JSON.parse(localStorage.getItem("vps-preferences") || "{}").defaultPage).toBe("/servers");
    expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "vps-preferences-updated" }));
  });

  it("exposes the auto-probe toggle and interval under the new VPS 自动探测 section", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      ...serverPrefs,
      autoProbeEnabled: true,
      autoProbeIntervalSec: 60,
    });

    render(wrap(<PreferencesPageClient />));

    // 等 /api/preferences 加载 + 切到 enabled=true
    const section = (await screen.findByRole("heading", { name: /服务器自动探测/ })).closest("section");
    expect(section).not.toBeNull();
    const toggle = screen.getByRole("switch", { name: "打开服务器页面时自动探测服务器状态" }) as HTMLButtonElement;
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(within(section!).getByRole("button", { name: "1 分钟" })).toHaveAttribute("aria-pressed", "true");
  });

  it("disables the auto-probe interval picker when 自动探测 is off", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      ...serverPrefs,
      autoProbeEnabled: false,
      autoProbeIntervalSec: 60,
    });

    render(wrap(<PreferencesPageClient />));

    const toggle = await screen.findByRole("switch", { name: "打开服务器页面时自动探测服务器状态" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    const section = screen.getByRole("heading", { name: /服务器自动探测/ }).closest("section");
    expect(section).not.toBeNull();
    const intervalButton = within(section!).getByRole("button", { name: "1 分钟" });
    expect(intervalButton).toBeDisabled();
  });
});
