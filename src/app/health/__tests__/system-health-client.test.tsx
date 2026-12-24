import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { I18nProvider } from "@/lib/i18n/provider";
import { checksByUrgency, SystemHealthClient } from "../system-health-client";
import { FleetResourceSummary } from "@/app/vps-status/health-dashboard-parts";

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

function renderSystem(locale: "zh" | "en" = "zh", initial = systemHealth) {
	return render(
		<I18nProvider initialLocale={locale}>
			<SystemHealthClient initialSystemHealth={initial} />
		</I18nProvider>,
	);
}

it("averages each online reading independently and keeps zero distinct from missing data", () => {
	const server = { serverName: "node", host: "localhost", enabled: true, lastCheck: "" };
	render(<FleetResourceSummary t={key => key} overview={{
		total: 3, online: 2, offline: 1, critical: 0, warning: 0,
		servers: [
			{ ...server, serverId: "a", status: "healthy", cpu: 0, loadAvg1m: 0 },
			{ ...server, serverId: "b", status: "healthy", diskMax: 64, loadAvg1m: 2 },
			{ ...server, serverId: "c", status: "offline", cpu: 30, mem: 20, loadAvg1m: 8 },
		],
	}} />);
	const metric = (name: string) => screen.getByText(`healthPage.fleet.${name}`).nextElementSibling;
	expect(metric("avgCpu")).toHaveTextContent("0%");
	expect(metric("avgDisk")).toHaveTextContent("64%");
	expect(metric("avgMem")).toHaveTextContent("—");
	expect(metric("avgLoad")).toHaveTextContent(/^1$/);
	expect(screen.getByText(/healthPage.fleet.netIn/)).toHaveTextContent("—");
});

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
				<SystemHealthClient initialSystemHealth={null} />
			</I18nProvider>,
		);
		expect(await screen.findByRole("alert")).toHaveTextContent("健康检查接口不可用");
		expect(screen.getByRole("button", { name: /重试|Retry/i })).toBeEnabled();
	});

	it("refreshes the system report manually while leaving fleet polling on the VPS surface", async () => {
		renderSystem();
		expect(await screen.findByText("通知渠道配置")).toBeInTheDocument();
		const refresh = screen.getByRole("button", { name: "刷新" });
		await waitFor(() => expect(refresh).toBeEnabled());
		vi.mocked(api.get).mockClear();
		fireEvent.click(refresh);
		await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/system-health"));
		expect(screen.queryByRole("button", { name: "切换健康状态自动刷新" })).not.toBeInTheDocument();
		expect(screen.queryByText("自动刷新")).not.toBeInTheDocument();
		expect(screen.getByRole("link", { name: /VPS|舰队|Fleet|状态/i })).toBeInTheDocument();
	});

	it("links to open incidents and names the available channels without assuming delivery", async () => {
		const check = { id: "notification-settings", label: "", message: "", status: "healthy", params: { channels: "email,telegram" } };
		vi.mocked(api.get).mockResolvedValue({ ...systemHealth, checks: [check] });
		render(<I18nProvider initialLocale="zh"><SystemHealthClient /></I18nProvider>);
		expect(screen.getByRole("link", { name: "查看未关闭告警" })).toHaveAttribute("href", "/alert-rules#incidents");
		expect(await screen.findByText(/站内通知.*邮件.*Telegram/)).toBeVisible();
		vi.mocked(api.get).mockResolvedValue({ ...systemHealth, checks: [{ ...check, status: "warning", params: undefined }] });
		fireEvent.click(screen.getByRole("button", { name: "刷新" }));
		expect(await screen.findByText(/离开控制台/)).toHaveTextContent("站内通知");
		expect(screen.queryByText(/不会通知到任何人/)).toBeNull();
	});

	it("loads system-health through the system-health API only", async () => {
		render(
			<I18nProvider initialLocale="zh">
				<SystemHealthClient initialSystemHealth={null} />
			</I18nProvider>,
		);
		await waitFor(() => {
			expect(api.get).toHaveBeenCalledWith("/api/system-health");
		});
		expect(api.get).not.toHaveBeenCalledWith("/api/health");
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

	it("keeps fleet navigation and manual refresh in the shared wrapping toolbar", async () => {
		renderSystem();
		expect(await screen.findByText("通知渠道配置")).toBeInTheDocument();
		const auditLink = screen.getByRole("link", { name: /审计|Audit/i });
		const headerRow = auditLink.parentElement as HTMLElement;
		const headerTokens = headerRow.className.split(/\s+/);
		expect(headerTokens).toContain("flex-col");
		expect(headerTokens).toContain("sm:flex-row");
		const vpsLink = screen.getByRole("link", { name: /VPS|舰队|Fleet|状态/i });
		const topRow = vpsLink.parentElement?.parentElement as HTMLElement;
		const topTokens = topRow.className.split(/\s+/);
		expect(topTokens).toContain("flex-wrap");
		expect(topRow).toHaveAttribute("data-toolbar");
	});

	it("localizes system self-check in English", async () => {
		render(
			<I18nProvider initialLocale="en">
				<SystemHealthClient
					initialSystemHealth={{
						generatedAt: "2026-05-30T00:00:00.000Z",
						summary: { total: 2, healthy: 1, warning: 1, critical: 0, overall: "warning" },
						checks: [
							{
								id: "database",
								label: "数据库连接",
								status: "healthy",
								message: "数据库可查询",
								messageCode: "healthy",
							},
							{
								id: "notification-settings",
								label: "通知渠道配置",
								status: "warning",
								message: "Notification channels can be configured in system settings",
								messageCode: "warning",
							},
						],
					}}
				/>
			</I18nProvider>,
		);
		expect(await screen.findByText("System self-check")).toBeInTheDocument();
		expect(screen.getByText("2 checks · 1 healthy · 1 warning · 0 critical")).toBeInTheDocument();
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
