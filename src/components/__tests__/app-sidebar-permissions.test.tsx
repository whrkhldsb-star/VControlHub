import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppSidebar } from "../app-sidebar";
import { navItems } from "../nav-items";
import { ToastProvider } from "../toast-provider";
import { loadSidebarDeclaredPermissions } from "@/lib/auth/declared-permissions";
import { BUILTIN_IDENTITY_TEMPLATES, customerPermissions } from "@/lib/auth/identity-templates";
import { SessionGateProvider } from "@/lib/auth/session-context";
import { gateFromRoles, type SessionGate } from "@/lib/auth/session-gate";
import { I18nProvider } from "@/lib/i18n/provider";
import type { Permission } from "@/lib/auth/rbac";

const navigationMocks = vi.hoisted(() => ({ pathname: "/dashboard" }));

vi.mock("next/navigation", () => ({
  usePathname: () => navigationMocks.pathname,
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

vi.mock("../sign-out-button", () => ({
  SignOutButton: () => <button type="button">退出登录</button>,
}));

vi.mock("../change-password-modal", () => ({
  ChangePasswordModal: () => null,
}));

vi.mock("../notification-bell", () => ({
  NotificationBell: () => <button type="button" aria-label="通知" />,
}));

vi.mock("../theme-toggle", () => ({
  ThemeToggle: () => <button type="button" aria-label="Switch to light mode" />,
}));

vi.mock("../language-toggle", () => ({
  LanguageToggle: () => <button type="button" aria-label="语言" />,
}));

vi.mock("../customer-switcher", () => ({
  CustomerSwitcher: () => null,
}));

function renderWithGate(
  gate: SessionGate,
  declaredPermissionsByHref: Record<string, readonly Permission[]> = {},
) {
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <I18nProvider initialLocale="zh">
        <ToastProvider>
          <SessionGateProvider value={gate}>{children}</SessionGateProvider>
        </ToastProvider>
      </I18nProvider>
    );
  }
  return render(
    <AppSidebar
      username="admin"
      declaredPermissionsByHref={declaredPermissionsByHref}
    />,
    { wrapper: Wrapper },
  );
}

// Sidebar permission map used across the tests below. Mirrors the shape that
// `loadSidebarDeclaredPermissions()` produces from `src/generated/route-catalog.json` so
// the AppSidebar filter can be tested in isolation from the catalog.
const SAMPLE_DECLARED = {
  "/dashboard": [],
  "/servers": ["command:create", "command:execute", "server:read", "server:ssh", "server:write"],
  "/files": ["share:create", "storage:delete", "storage:manage-node", "storage:read", "storage:write"],
  "/backups": ["backup:create", "backup:read", "backup:restore"],
  "/users": ["user:manage", "user:read"],
  "/api-tokens": ["api-token:manage"],
  "/audit": ["audit:read"],
} as const satisfies Record<string, readonly Permission[]>;

// Three pre-baked gates: a read-only session, a storage-manager session (no
// user-management), and a full admin session. Built directly so the tests are
// not coupled to the live DEFAULT_ROLE_PERMISSIONS table.
const READ_ONLY_GATE: SessionGate = {
  roles: [],
  permissions: ["server:read", "storage:read"],
  authenticated: true,
};
const STORAGE_GATE: SessionGate = {
  roles: [],
  permissions: ["storage:read", "storage:write", "storage:manage-node", "share:create"],
  authenticated: true,
};
const ADMIN_GATE: SessionGate = gateFromRoles(["admin"]);

/** The wide-screen sidebar; the phone drawer (`#mobile-app-navigation`) mounts the same tree beside it. */
function desktopNav() {
  return within(document.querySelector<HTMLElement>("aside[data-app-sidebar]:not(#mobile-app-navigation)")!);
}

function drawer() {
  return within(document.getElementById("mobile-app-navigation")!);
}

/** Group headings of one navigation, in order, with whether each is open. */
function groupHeadings(nav: "desktop" | "mobile") {
  return Array.from(document.querySelectorAll<HTMLButtonElement>(`[aria-controls^="nav-group-${nav}-"]`)).map(
    (toggle) => [toggle.textContent, toggle.getAttribute("aria-expanded")],
  );
}

const ALL_GROUPS = ["总览", "服务器与监控", "文件与传输", "应用", "自动化与审批", "AI 与知识", "工单与集成", "平台运维", "组织与系统"];

/** Ops/collab groups are collapsed by default for scanability — expand when asserting nested links. */
async function expandNavGroup(name: RegExp) {
  const user = userEvent.setup();
  // Desktop + mobile sidebars both mount the same nav tree in tests.
  const groups = screen.getAllByRole("button", { name });
  for (const group of groups) {
    if (group.getAttribute("aria-expanded") !== "true") {
      await user.click(group);
    }
  }
}

describe("AppSidebar permission-gated render", () => {
  beforeEach(() => {
    navigationMocks.pathname = "/dashboard";
    localStorage.removeItem("vch:nav-groups");
    localStorage.removeItem("vch:nav-pins");
  });

  it("opens the daily core groups on a wide screen and keeps the rest collapsed by default", () => {
    renderWithGate(ADMIN_GATE, SAMPLE_DECLARED);

    expect(groupHeadings("desktop")).toEqual(ALL_GROUPS.map((name) => [
      name,
      ["总览", "服务器与监控", "文件与传输"].includes(name) ? "true" : "false",
    ]));
  });

  it("opens only the current page's group in the phone drawer, below the favourites", () => {
    navigationMocks.pathname = "/backups";
    localStorage.setItem("vch:nav-pins", JSON.stringify(["/files"]));
    renderWithGate(ADMIN_GATE, SAMPLE_DECLARED);

    // Every group's name, all but the current one folded: the drawer's first screen shows where each page lives.
    expect(groupHeadings("mobile")).toEqual(ALL_GROUPS.map((name) => [name, name === "平台运维" ? "true" : "false"]));
    const favourites = drawer().getByText("收藏");
    expect(favourites.compareDocumentPosition(drawer().getByRole("button", { name: "总览" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Rows are 44px touch targets on a phone, with no padding between groups on top of that.
    expect(drawer().getByRole("button", { name: "总览" })).toHaveClass("max-lg:min-h-11");
    expect(drawer().getByRole("button", { name: "总览" }).parentElement).toHaveClass("max-lg:py-0");
    expect(drawer().getAllByRole("link", { name: "文件管理" })).toHaveLength(1);
    expect(drawer().getByRole("link", { name: "备份与迁移" })).toHaveAttribute("aria-current", "page");
    // The wide-screen sidebar keeps its daily core open beside the current group.
    expect(groupHeadings("desktop").filter(([, open]) => open === "true").map(([name]) => name)).toEqual(["总览", "服务器与监控", "文件与传输", "平台运维"]);
  });

  it("keeps every group when stored choices name groups that no longer exist, and drops those choices", async () => {
    const user = userEvent.setup();
    localStorage.setItem("vch:nav-groups", JSON.stringify({ system: true, assist: false, overview: false, files: "yes" }));
    renderWithGate(ADMIN_GATE, SAMPLE_DECLARED);

    expect(groupHeadings("desktop")).toEqual(ALL_GROUPS.map((name) => [name, ["服务器与监控", "文件与传输"].includes(name) ? "true" : "false"]));
    await user.click(desktopNav().getByRole("button", { name: "平台运维" }));
    expect(desktopNav().getByRole("button", { name: "平台运维" })).toHaveAttribute("aria-expanded", "true");
    expect(JSON.parse(localStorage.getItem("vch:nav-groups") ?? "{}")).toEqual({ overview: false, platform: true });
  });

  it("labels the account menu beside the account name and keeps the personal entries in it", async () => {
    const user = userEvent.setup();
    renderWithGate(ADMIN_GATE, SAMPLE_DECLARED);

    const account = drawer().getByRole("button", { name: "账户与偏好" });
    expect(account).toHaveTextContent("admin");
    expect(account).toHaveTextContent("账户与偏好");
    await user.click(account);
    expect(drawer().getByRole("link", { name: "账户安全" })).toHaveAttribute("href", "/account/security");
    expect(drawer().getByRole("button", { name: "修改密码" })).toBeInTheDocument();
    expect(drawer().getByRole("link", { name: "个人偏好" })).toHaveAttribute("href", "/settings#personal-preferences");
  });

  it("treats the post-login root route as the dashboard workspace", () => {
    navigationMocks.pathname = "/";
    renderWithGate(ADMIN_GATE, SAMPLE_DECLARED);

    expect(screen.getAllByRole("button", { name: /^总览/ })[0]).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByRole("link", { name: "仪表盘" })[0]).toHaveAttribute("aria-current", "page");
  });

  it("hides main nav items whose declared permissions the session lacks", async () => {
    renderWithGate(READ_ONLY_GATE, SAMPLE_DECLARED);
    await expandNavGroup(/文件与传输/);

    // /dashboard has no declared permissions → visible to anyone authenticated.
    expect(screen.getAllByRole("link", { name: /仪表盘/ }).length).toBeGreaterThan(0);
    // Read permissions are enough to discover and open the read-only pages.
    expect(screen.getAllByRole("link", { name: /^服务器$/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /文件管理/ }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: /备份与迁移/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /用户管理/ })).not.toBeInTheDocument();
  });

  it("hides the organization pages a read-only session may not open", () => {
    renderWithGate(READ_ONLY_GATE, SAMPLE_DECLARED);

    // READ_ONLY_GATE has only read access to servers/files; system controls stay gated.
    expect(screen.queryByRole("link", { name: /用户管理/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /API Token/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /审计日志/ })).not.toBeInTheDocument();
  });

  it("shows a customer account only the groups it may open a page in, and no platform-only page", async () => {
    const viewer = BUILTIN_IDENTITY_TEMPLATES.find((template) => template.key === "viewer")!;
    const permissions = customerPermissions(viewer.permissions);
    renderWithGate(gateFromRoles([], permissions, "team_customer"), loadSidebarDeclaredPermissions(navItems.map((item) => item.href)));
    await expandNavGroup(/^平台运维$/);
    await expandNavGroup(/^组织与系统$/);

    expect(groupHeadings("desktop").map(([name]) => name)).toEqual(ALL_GROUPS.filter((name) => name !== "AI 与知识"));
    const platform = document.getElementById("nav-group-desktop-platform")!;
    expect(within(platform).getAllByRole("link").map((link) => link.textContent)).toEqual(["状态展示页"]);
    for (const page of ["平台健康", "Hub 主机监控", "备份与迁移", "状态展示页设置", "设置", "客户管理"]) {
      expect(screen.queryByRole("link", { name: page })).not.toBeInTheDocument();
    }
  });

  it("admits items via canAny — storage manager sees /files but not /users", async () => {
    renderWithGate(STORAGE_GATE, SAMPLE_DECLARED);
    await expandNavGroup(/文件与传输/);

    expect(screen.getAllByRole("link", { name: /文件管理/ }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: /用户管理/ })).not.toBeInTheDocument();
  });

  it("admits every item for admin role (no filter triggers)", async () => {
    renderWithGate(ADMIN_GATE, SAMPLE_DECLARED);

    // Non-current workspaces stay collapsed; expand the groups under test.
    await expandNavGroup(/文件与传输/);
    await expandNavGroup(/^自动化与审批$/);
    await expandNavGroup(/^平台运维$/);
    await expandNavGroup(/^组织与系统$/);

    expect(screen.getAllByRole("link", { name: /仪表盘/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /^服务器$/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /文件管理/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /备份与迁移/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /用户管理/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /API Token/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /审计日志/ }).length).toBeGreaterThan(0);
  });

  it("hides every permission-gated item when the provider is missing (fail-safe default)", () => {
    function Wrapper({ children }: { children: ReactNode }) {
      return <I18nProvider initialLocale="zh">{children}</I18nProvider>;
    }
    render(
      <AppSidebar username="admin" declaredPermissionsByHref={SAMPLE_DECLARED} />,
      { wrapper: Wrapper },
    );

    // Dashboard has no declared perms → still visible.
    expect(screen.getAllByRole("link", { name: /仪表盘/ }).length).toBeGreaterThan(0);
    // Every permission-gated item is hidden.
    expect(screen.queryByRole("link", { name: /^服务器$/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /备份与迁移/ })).not.toBeInTheDocument();
  });
});
