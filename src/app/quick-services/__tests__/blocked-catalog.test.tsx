import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { QuickServicesClient } from "../quick-services-client";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }), useSearchParams: () => null }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

it("keeps the catalog browsable while SSH blocks installation and links to that node's diagnosis", async () => {
	window.history.replaceState({}, "", "/quick-services?server=srv1");
	vi.mocked(api.get).mockResolvedValue({
		servers: [{ id: "srv1", name: "Shanghai", host: "example.test" }],
		docker: { available: false, dockerIssue: "ssh", message: "SSH 连接失败", installHint: "请检查 SSH 端口" },
		catalog: [{
			slug: "alist", name: "AList", category: "storage", description: "File list", image: "xhofe/alist:latest",
			status: "available", defaultPort: 5244, source: "local", path: "/",
		}],
	});
	renderWithI18n(<QuickServicesClient requestedServer="srv1" canManage canManageHubHost={false} />, { locale: "zh" });
	expect(await screen.findByText("目录应用 · 1")).toBeVisible();
	expect(screen.getByText("SSH 连接失败")).toBeVisible();
	expect(screen.getByRole("link", { name: "去节点诊断" })).toHaveAttribute("href", "/servers?serverId=srv1");
	expect(screen.getAllByRole("link", { name: "安装已暂停，查看原因" })[0]).toHaveAttribute("href", "#docker-status");
	expect(screen.queryByRole("button", { name: "一键安装" })).not.toBeInTheDocument();
	expect(screen.queryByText(/可安装 ·/)).not.toBeInTheDocument();
});
