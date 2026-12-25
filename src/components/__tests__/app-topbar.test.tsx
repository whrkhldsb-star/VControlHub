import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n/provider";
import { AppTopbar } from "../app-topbar";

const navigation = vi.hoisted(() => ({ pathname: "/files/webdav" }));
const customers = vi.hoisted(() => ({ data: null as { currentTeamId: string; teams: Array<{ id: string; name: string }> } | null }));

vi.mock("next/navigation", () => ({
  usePathname: () => navigation.pathname,
}));

vi.mock("@/lib/hooks/use-team-directory", async (original) => ({
  ...await original<typeof import("@/lib/hooks/use-team-directory")>(), useTeamDirectory: () => ({ data: customers.data }),
}));

vi.mock("../notification-bell", () => ({
  NotificationBell: () => <button type="button" aria-label="通知" />,
}));

vi.mock("../theme-toggle", () => ({
  ThemeToggle: () => <button type="button" aria-label="切换到浅色模式" />,
}));

vi.mock("../language-toggle", () => ({
  LanguageToggle: () => <button type="button" aria-label="切换到英文" />,
}));

function renderTopbar() {
  return render(
    <I18nProvider initialLocale="zh">
      <AppTopbar appName="VControlHub" />
    </I18nProvider>,
  );
}

describe("AppTopbar", () => {
  afterEach(() => {
    navigation.pathname = "/files/webdav";
    localStorage.removeItem("vch:recent-pages");
    document.documentElement.removeAttribute("data-sidebar");
    customers.data = null;
  });

  it("shows where the page sits in the navigation as a breadcrumb", () => {
    renderTopbar();

    const breadcrumb = screen.getByRole("navigation", { name: "当前位置" });
    expect(breadcrumb).toHaveTextContent("文件与传输");
    expect(screen.getByRole("link", { name: "文件管理" })).toHaveAttribute("href", "/files");
    expect(screen.getByText("WebDAV 接入")).toHaveAttribute("aria-current", "page");
  });

  it("makes a sub-page's parent an arrow back up on a phone, where its name was squeezed to nothing", () => {
    renderTopbar();

    const link = screen.getByRole("link", { name: "文件管理" });
    const parent = link.closest("li");
    expect(parent).not.toHaveClass("max-sm:hidden");
    expect(parent).toHaveClass("max-sm:shrink-0");
    expect(link.querySelector("svg")).toHaveClass("sm:hidden");
    expect(within(link).getByText("文件管理")).toHaveClass("max-sm:sr-only");
    // The arrow takes the separator's place; from a tablet on the names stand with a separator between them.
    expect(screen.getByText("WebDAV 接入").closest("li")?.querySelector("svg")).toHaveClass("max-sm:hidden");
  });

  it("leaves out the group before it cuts three names on a tablet, and only on a phone when there are two", () => {
    const { unmount } = renderTopbar();

    expect(screen.getByText("文件与传输").closest("li")).toHaveClass("max-lg:hidden");
    // The separator after the hidden group goes with it.
    expect(screen.getByRole("link", { name: "文件管理" }).closest("li")?.querySelector("svg")).toHaveClass("max-lg:hidden");
    unmount();

    navigation.pathname = "/backups";
    renderTopbar();
    const group = screen.getByText("平台运维").closest("li");
    expect(group).toHaveClass("max-sm:hidden");
    expect(group).not.toHaveClass("max-lg:hidden");
  });

  it.each([
    ["/backups", "平台运维", "备份与迁移"],
    ["/itsm", "工单与集成", "ITSM 集成"],
    ["/settings", "组织与系统", "设置"],
    ["/account/security", "账户与偏好", "账户安全"],
  ])("names the group %s sits in, as the sidebar and account menu show it", (pathname, group, page) => {
    navigation.pathname = pathname;
    renderTopbar();

    const crumbs = within(screen.getByRole("navigation", { name: "当前位置" })).getAllByRole("listitem");
    expect(crumbs.map((crumb) => crumb.textContent)).toEqual([group, page]);
  });

  it("gives a long page name the room of the customer's on a phone, where both were cut", () => {
    customers.data = { currentTeamId: "own", teams: [{ id: "own", name: "平台自用" }] };
    for (const [pathname, page, hidden] of [["/vps-status", "服务器状态", false], ["/playbooks", "Playbook 自动化", true], ["/files/webdav", "WebDAV 接入", true]] as const) {
      navigation.pathname = pathname;
      const { unmount } = renderTopbar();
      expect(screen.getByText(page)).toHaveAttribute("aria-current", "page");
      const name = within(screen.getByTestId("topbar-customer-scope")).getByText("平台自用");
      expect(name.classList.contains("max-sm:hidden"), page).toBe(hidden);
      unmount();
    }
  });

  it("names the browser tab after the current page", () => {
    navigation.pathname = "/alert-rules";
    renderTopbar();

    expect(document.title).toBe("告警规则 · VControlHub");
  });

  it("[G-10] names a ticket's tab after a ticket, not only \"details\"", () => {
    navigation.pathname = "/tickets/ticket-1";
    renderTopbar();

    expect(document.title).toBe("工单详情 · VControlHub");
  });

  it("exposes a visible search control that opens global search without relying on hidden shortcuts", async () => {
    const user = userEvent.setup();
    const opened = vi.fn();
    window.addEventListener("vcontrolhub:open-global-search", opened);
    try {
      renderTopbar();
      const search = screen.getByRole("button", { name: "全局搜索" });
      expect(search).toHaveAttribute("aria-keyshortcuts", "Control+K Meta+K");
      await user.click(search);
      expect(opened).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("vcontrolhub:open-global-search", opened);
    }
  });

  it("collapses the sidebar and remembers the choice", async () => {
    const user = userEvent.setup();
    renderTopbar();

    await user.click(screen.getByRole("button", { name: "收起侧边栏" }));

    expect(document.documentElement).toHaveAttribute("data-sidebar", "collapsed");
    expect(document.cookie).toContain("vch-sidebar=collapsed");
    expect(screen.getByRole("button", { name: "展开侧边栏" })).toHaveAttribute("aria-pressed", "true");
  });

  it("records visited pages for the command palette", () => {
    navigation.pathname = "/servers";
    renderTopbar();

    expect(JSON.parse(localStorage.getItem("vch:recent-pages") ?? "[]")).toContain("/servers");
  });

  it("keeps notifications and appearance controls in the bar", () => {
    renderTopbar();

    expect(screen.getByRole("button", { name: "通知" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "切换到浅色模式" })).toBeInTheDocument();
  });
});
