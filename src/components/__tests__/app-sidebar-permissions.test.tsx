import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppSidebar } from "../app-sidebar";
import { ToastProvider } from "../toast-provider";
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
	});

	it("opens the daily core groups and keeps the rest collapsed by default", () => {
		renderWithGate(ADMIN_GATE, SAMPLE_DECLARED);

		expect(screen.getAllByRole("button", { name: /^总览/ })[0]).toHaveAttribute("aria-expanded", "true");
		expect(screen.getAllByRole("button", { name: /^服务器/ })[0]).toHaveAttribute("aria-expanded", "true");
		expect(screen.getAllByRole("button", { name: /文件与传输/ })[0]).toHaveAttribute("aria-expanded", "true");
		expect(screen.getAllByRole("button", { name: /^自动化/ })[0]).toHaveAttribute("aria-expanded", "false");
		expect(screen.getAllByRole("button", { name: /系统管理/ })[0]).toHaveAttribute("aria-expanded", "false");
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
		expect(screen.getAllByRole("link", { name: /VPS 管理/ }).length).toBeGreaterThan(0);
		expect(screen.getAllByRole("link", { name: /文件管理/ }).length).toBeGreaterThan(0);
		expect(screen.queryByRole("link", { name: /备份与迁移/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("link", { name: /用户管理/ })).not.toBeInTheDocument();
	});

	it("hides the system-management section entirely when no system nav items are visible", () => {
		renderWithGate(READ_ONLY_GATE, SAMPLE_DECLARED);

		// READ_ONLY_GATE has only read access to servers/files; system controls stay gated.
		expect(screen.queryByRole("link", { name: /用户管理/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("link", { name: /API Token/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("link", { name: /审计日志/ })).not.toBeInTheDocument();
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
		await expandNavGroup(/^自动化/);
		await expandNavGroup(/系统管理/);

		expect(screen.getAllByRole("link", { name: /仪表盘/ }).length).toBeGreaterThan(0);
		expect(screen.getAllByRole("link", { name: /VPS 管理/ }).length).toBeGreaterThan(0);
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
		expect(screen.queryByRole("link", { name: /VPS 管理/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("link", { name: /备份与迁移/ })).not.toBeInTheDocument();
	});
});
