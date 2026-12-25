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
  expect(screen.getByRole("link", { name: "去服务器诊断" })).toHaveAttribute("href", "/servers?serverId=srv1");
  // The reason stands once, above the catalog; every card's install button waits, disabled and described by it.
  expect(screen.getAllByText("SSH 连接失败")).toHaveLength(1);
  const installs = screen.getAllByRole("button", { name: "一键安装" });
  expect(installs.length).toBeGreaterThan(0);
  for (const install of installs) {
    expect(install).toBeDisabled();
    expect(install).toHaveAccessibleDescription(/SSH 连接失败/);
  }
  expect(screen.queryByText(/可安装 ·/)).not.toBeInTheDocument();
});
