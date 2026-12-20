import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";

import { I18nProvider } from "@/lib/i18n/provider";
import { ToastProvider } from "@/components/toast-provider";

vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() } }));

vi.mock("@/lib/auth/require-session", () => ({
  requireSession: vi.fn().mockResolvedValue({
    userId: "u1",
    username: "admin",
    roles: ["viewer"],
    permissions: ["deploy:read", "deploy:run", "deploy:export", "server:read", "command:read"],
    currentTeamId: "team-a",
    mustChangePassword: false,
  }),
}));

vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn((_session, permission: string) => {
    if (permission === "team:manage") return false;
    return ["deploy:read", "deploy:run", "deploy:export", "server:read", "command:read"].includes(permission);
  }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/deployments",
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn().mockResolvedValue({
    get: vi.fn().mockReturnValue(undefined),
  }),
}));

vi.mock("@/lib/deployment/service", async (original) => ({
  ...(await original<typeof import("@/lib/deployment/service")>()),
  listDeploymentRuns: vi.fn().mockResolvedValue([]),
  listDeploymentTemplatePage: vi.fn().mockResolvedValue({ nextCursor: null, templates: [
    {
      id: "tmpl1",
      name: "Docker Compose 更新",
      description: "部署服务",
      command: "cd {{project_dir}} && docker compose up -d",
      variables: ["project_dir"],
    },
  ] }),
}));

const { loadTargets } = vi.hoisted(() => ({ loadTargets: vi.fn() }));
vi.mock("@/app/servers/inventory-actions", () => ({ loadServerOperationTargets: loadTargets }));

import { api } from "@/lib/http/api-client";
import { listDeploymentRuns } from "@/lib/deployment/service";
import DeploymentsPage from "../page";

const postMock = vi.mocked(api.post);
const listDeploymentRunsMock = vi.mocked(listDeploymentRuns);

const wrap = (ui: React.ReactNode) =>
  render(
    <I18nProvider initialLocale="zh">
      <ToastProvider>{ui}</ToastProvider>
    </I18nProvider>,
  );

const sampleExport = {
  export: {
    id: "exp-uuid-1",
    name: "vcontrolhub-portable",
    manifest: { appName: "vcontrolhub", domain: "console.example.test" },
    files: {
      "env.production.example": 'DATABASE_URL="REPLACE_WITH_DATABASE_URL"\n',
      "deploy.sh": "npm run build\n",
      "Caddyfile.example": "example.com { reverse_proxy 127.0.0.1:3000 }\n",
    },
  },
};

describe("DeploymentsPage deploy-export panel", () => {
  beforeEach(() => {
    loadTargets.mockReset().mockResolvedValue({ rows: [], total: 0, enabledCount: 0, page: 1, pageSize: 24 });
    postMock.mockReset();
    postMock.mockResolvedValue(sampleExport);
    listDeploymentRunsMock.mockReset();
    listDeploymentRunsMock.mockResolvedValue([]);
  });

  it("renders the panel, generates a portable export, and shows the ZIP download + tree preview", async () => {
    const user = userEvent.setup();
    wrap(await DeploymentsPage({ searchParams: Promise.resolve({}) }));

    await user.click(screen.getByText("迁移部署导出"));
    expect(screen.getByText("迁移部署导出包")).toBeInTheDocument();
    await user.type(screen.getByLabelText("目标域名"), " Console.Example.Test ");
    await user.type(screen.getByLabelText("应用标识"), " VControlHub ");
    await user.click(screen.getByRole("button", { name: "生成导出包" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith(
      "/api/deploy-export",
      { domain: "console.example.test", appName: "vcontrolhub" },
    ));
    expect(await screen.findByText("vcontrolhub-portable")).toBeInTheDocument();

    // The new UI: ZIP download button is present, JSON download button is gone.
    expect(screen.getByTestId("deploy-export-zip")).toHaveTextContent("一键导出 ZIP");
    expect(screen.queryByRole("button", { name: "下载 JSON" })).toBeNull();

    // The tree view exposes the three generated files.
    expect(screen.getByTestId("deploy-export-tree")).toBeInTheDocument();
    expect(screen.getByTestId("deploy-export-file-env.production.example")).toBeInTheDocument();
    expect(screen.getByTestId("deploy-export-file-deploy.sh")).toBeInTheDocument();
    expect(screen.getByTestId("deploy-export-file-Caddyfile.example")).toBeInTheDocument();

    // The preview pane shows a per-file rollback select plus the active file content.
    // The panel picks the first alphabetical file by default — `Caddyfile.example`.
    expect(screen.getByTestId("deploy-export-file-select")).toBeInTheDocument();
    expect(screen.getByTestId("deploy-export-rollback")).toBeInTheDocument();
    expect(screen.getByTestId("deploy-export-download-active")).toBeInTheDocument();
    expect(screen.getByTestId("deploy-export-preview")).toHaveTextContent(
      /reverse_proxy 127\.0\.0\.1:3000/,
    );
  });

  it("loads deployment targets through the paginated server action", async () => {
    wrap(await DeploymentsPage({ searchParams: Promise.resolve({}) }));
    await waitFor(() => expect(loadTargets).toHaveBeenCalledWith("deployment", { query: "", page: 1 }));
  });

  it("collapses repeated guidance and links a pending deployment to its approval record", async () => {
    listDeploymentRunsMock.mockResolvedValue([{
      id: "run-1",
      templateId: "tmpl1",
      template: { name: "Docker Compose 更新" },
      serverIds: ["srv1"],
      createdAt: new Date("2026-08-09T01:00:00.000Z"),
      status: "PENDING_APPROVAL",
      commandRequestId: "req-1",
      commandRequest: { status: "PENDING_APPROVAL" },
      snapshotId: "snap-1",
      snapshot: { rollbackCommand: "docker compose down" },
      variables: { project_dir: "/srv/app" },
      renderedCommand: "cd /srv/app && docker compose up -d",
      rollbackAttempts: [],
      errorMessage: null,
    }] as unknown as Awaited<ReturnType<typeof listDeploymentRuns>>);

    wrap(await DeploymentsPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText("使用流程").closest("details")).not.toHaveAttribute("open");
    expect(screen.getAllByText("下一步：等待审批。")).toHaveLength(2);
    for (const link of screen.getAllByRole("link", { name: "查看审批与执行记录" })) {
      expect(link).toHaveAttribute("href", "/requests?requestId=req-1");
    }
    expect(screen.queryByText("cd /srv/app && docker compose up -d")).toBeNull();
    const rollbacks = screen.getAllByRole("button", { name: "回滚到上一版本" });
    expect(rollbacks).toHaveLength(2);
    for (const button of rollbacks) expect(button).toBeDisabled();
    expect(screen.queryByRole("button", { name: "按此记录重发" })).toBeNull();
    // Every status pill on the page comes from the shared badge, not a hand-rolled span.
    expect(screen.getAllByText("等待审批").every((pill) => pill.hasAttribute("data-status-badge"))).toBe(true);
  });

  it("[U5-16] shows a reader its run records without the launch steps it cannot take", async () => {
    const { sessionHasPermission } = await import("@/lib/auth/authorization");
    await vi.mocked(sessionHasPermission).withImplementation((_session, permission) => ["deploy:read", "server:read", "command:read"].includes(permission), async () => {
      wrap(await DeploymentsPage({ searchParams: Promise.resolve({}) }));
      expect(screen.getByText("查看本客户的部署运行记录：用了哪个模板、部署到哪些服务器，以及审批和执行结果。")).toBeInTheDocument();
      expect(screen.queryByText(/选择部署模板 →/)).toBeNull();
      expect(screen.queryByText("使用流程")).toBeNull();
      expect(screen.getByText("暂无可查看的部署记录。操作员运行部署后，记录会显示在这里。")).toBeInTheDocument();
    });
  });

  it("puts a template's name into the resend reason as it is written", async () => {
    // The sentence was filled in with String.replaceAll, which reads "$&" and "$'" in the inserted text as
    // instructions: the stored reason of a resend read "回退重发：备份 {name} 库 …".
    const user = userEvent.setup();
    const name = "备份 $& 库 $' $$";
    listDeploymentRunsMock.mockResolvedValue([{
      id: "run-1",
      templateId: "tmpl1",
      template: { name },
      createdBy: "u1",
      serverIds: ["srv1"],
      createdAt: new Date("2026-08-09T01:00:00.000Z"),
      status: "FAILED",
      commandRequestId: "req-1",
      snapshotId: "snap-1",
      snapshot: { rollbackCommand: "docker compose down" },
      variables: { project_dir: "/srv/app" },
      renderedCommand: "cd /srv/app && docker compose up -d",
      rollbackAttempts: [],
      errorMessage: null,
    }] as unknown as Awaited<ReturnType<typeof listDeploymentRuns>>);
    postMock.mockResolvedValue({});

    wrap(await DeploymentsPage({ searchParams: Promise.resolve({}) }));

    await user.click(screen.getByRole("button", { name: "按此记录重发" }));
    await user.click(screen.getByRole("button", { name: "确认重发" }));
    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/api/deployments", expect.any(String), expect.objectContaining({
      headers: { "Idempotency-Key": expect.any(String) },
    })));
    const body = JSON.parse(String(postMock.mock.calls.find(([url]) => url === "/api/deployments")?.[1])) as { reason: string };
    expect(body.reason).toBe(`回退重发：${name}`);
  });

  it("bounds the ?error= flash so a crafted link cannot fill the danger banner", async () => {
    const crafted = "假".repeat(900);
    wrap(await DeploymentsPage({ searchParams: Promise.resolve({ error: crafted }) }));

    const banner = screen.getByRole("alert");
    expect(banner).toHaveTextContent("部署提交失败：");
    // 300 echoed characters, not the 900 the URL carried.
    expect(banner.textContent?.match(/假/g)).toHaveLength(300);
  });
});
