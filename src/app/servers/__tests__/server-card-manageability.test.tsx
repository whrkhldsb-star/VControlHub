import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

const run = vi.hoisted(() => ({ current: { status: "idle" } as Record<string, unknown> }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }), usePathname: () => "/servers", useSearchParams: () => new URLSearchParams() }));
vi.mock("../server-connection-action", () => ({ ServerConnectionAction: () => null }));
vi.mock("../server-card-actions", () => ({ ServerCardActions: () => null }));
vi.mock("../use-server-diagnostics", () => ({ useServerDiagnostics: () => ({ diagnosticRun: run.current, runRealtimeDiagnostics: vi.fn() }) }));

import { ServerOverviewCard } from "../server-overview-card";
import type { ServerOverviewDetailsServer } from "../server-overview-details";

const server = {
	id: "s1", name: "web-1", host: "192.0.2.9", port: 22, username: "root", enabled: true, connectionType: "PASSWORD",
	managementMode: "DIRECT", operatingSystem: "LINUX", sshKey: null, pendingCommandCount: 0, targetCount: 0, latestCommands: [],
} as unknown as ServerOverviewDetailsServer;

describe("a server card's live state", () => {
	it("[F-21] calls a server whose host answers while its login fails not manageable, with the reason", () => {
		run.current = { status: "error", message: "SSH 登录被拒绝：用户名、密码或密钥不对。", checkedAt: "12:00", unmanageable: true };
		renderWithI18n(<ServerOverviewCard server={server} canManageServers canUseSshTerminal />);
		const status = screen.getByRole("status");
		expect(status).toHaveTextContent("无法管理");
		expect(status).toHaveAttribute("title", "主机有回应，但平台登录不上，在这台服务器上什么也执行不了：SSH 登录被拒绝：用户名、密码或密钥不对。（探测于 12:00）");
	});

	it("keeps calling a server whose host does not answer offline", () => {
		run.current = { status: "error", message: "连接超时", checkedAt: "12:00", unmanageable: false };
		renderWithI18n(<ServerOverviewCard server={server} canManageServers canUseSshTerminal />);
		expect(screen.getByRole("status")).toHaveTextContent("离线");
	});
});
