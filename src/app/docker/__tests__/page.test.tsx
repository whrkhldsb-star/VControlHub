import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DockerPageClient from "../docker-page-client";
import { api } from "@/lib/http/api-client";
import { ToastProvider } from "@/components/toast-provider";
import { I18nProvider } from "@/lib/i18n/provider";
import { expectBottomSheet, expectTouchTarget } from "@/test/ui-assertions";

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

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

function wrap(ui: React.ReactElement) {
  return <I18nProvider initialLocale="zh"><ToastProvider>{ui}</ToastProvider></I18nProvider>;
}

const runningContainer = {
  Id: "container_1234567890",
  Names: ["/web"],
  Image: "nginx:latest",
  State: "running",
  Status: "Up 5 minutes",
  Ports: [],
  Labels: { "com.docker.compose.project": "site", "com.docker.compose.service": "web" },
};

describe("DockerPage", () => {
  it("does not contact another daemon for an unavailable target in a shared link", async () => {
    window.history.replaceState({}, "", "/docker?server=unavailable");
    try {
      render(wrap(<DockerPageClient initialServers={[]} canManageHubHost />));
      expect(await screen.findByRole("alert")).toHaveTextContent("请求的服务器不可用");
      expect(api.get).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState({}, "", "/docker");
    }
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset().mockResolvedValue({ ok: true });
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/api/docker/resources?type=networks")) {
        return { data: [{ Name: "bridge", Id: "net_1", Driver: "bridge", Scope: "local" }] };
      }
      if (url.includes("/api/docker/resources?type=volumes")) {
        return { data: { Volumes: [{ Name: "cache", Driver: "local", Scope: "local" }] } };
      }
      if (url.includes("stats=")) return {};
      return {
        data: [runningContainer],
        dockerScope: {
          scope: "hub-host",
          socketPath: "/var/run/docker.sock",
          warning: "Docker 模块仅操作 VControlHub 所在主机的 Docker socket，不是跨 VPS 容器控制台；具备 docker:manage 的用户等同拥有本机容器管理能力。",
        },
      };
    });
  });

  it("shows the hub-host Docker socket boundary before container actions", async () => {
    render(wrap(<DockerPageClient initialServers={[]} />));

    expect(await screen.findByText("web")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "操作范围" })).toBeInTheDocument();
    expect(screen.getByText(/拥有 Docker 管理权限的用户/)).toBeInTheDocument();
    expect(screen.getByText(/\/var\/run\/docker\.sock/)).toBeInTheDocument();
  });

  it("offers the hub host only to a platform manager", async () => {
    // The API answers 403 for the hub-host scope unless the caller holds
    // team:manage, so a tenant-level operator must not be shown it — and must
    // land on their own server instead of on a scope they cannot read.
    render(
      wrap(
        <DockerPageClient
          initialServers={[
            { id: "srv_1", name: "web-01", host: "10.0.0.1" },
            { id: "srv_2", name: "db-01", host: "10.0.0.2" },
          ]}
          canManageHubHost={false}
        />,
      ),
    );

    const select = await screen.findByLabelText("Docker 目标");
    expect(within(select).queryByRole("option", { name: "本机（Hub Host）" })).toBeNull();
    expect((select as HTMLSelectElement).value).toBe("srv_1");
    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(
        "/api/docker/containers?serverId=srv_1",
        expect.anything(),
      ),
    );
  });

  it.each([
    ["noLinux", "Docker 只能管理已启用的 Linux 服务器"],
    ["noAccess", "缺的是权限：当前账号不能连接本客户的 Linux 服务器"],
  ] as const)("[U5-12] says only what is missing when a customer account has no target (%s)", async (reason, sentence) => {
    // The page described the hub host's socket, asked to pick a target from a picker that was not there, and showed
    // "no server you may manage, ask for access" twice, even where access could never make a Windows host one.
    render(wrap(<DockerPageClient initialServers={[]} canManageHubHost={false} noTargetReason={reason} />));

    expect(await screen.findByText("当前客户暂无有权管理的 Linux 服务器")).toBeInTheDocument();
    expect(screen.getByText(new RegExp(sentence))).toBeInTheDocument();
    expect(screen.queryByText(/VControlHub 所在主机|docker\.sock|加载中…|容器列表没有加载出来/)).not.toBeInTheDocument();
    expect(screen.queryByText("网络与数据卷")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /刷新|重新加载/ })).not.toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalled();
  });

  it("keeps logs and inspection available without server management rights", async () => {
    vi.mocked(api.get).mockImplementation(async url => {
      if (url.includes("type=networks")) return { data: [{ Name: "demo", Driver: "bridge" }] };
      if (url.includes("type=volumes")) return { data: { Volumes: [] } };
      if (url.includes("stats=")) return {};
      return { data: [runningContainer] };
    });
    render(wrap(<DockerPageClient initialServers={[{ id: "srv_1", name: "web-01", host: "10.0.0.1", canInstall: false }]} canManageHubHost={false} />));
    expect(await screen.findByRole("button", { name: "日志" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "查看网络 demo 的详情" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /重启|停止|删除|创建/ })).not.toBeInTheDocument();
  });

  it("says why the container list could not be loaded", async () => {
    // Whatever the server answered (no access to this server, too many requests), the page said it could not
    // reach the Docker API.
    const { ApiError } = await import("@/lib/http/api-client-error");
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/api/docker/resources")) return { data: [] };
      throw new ApiError(403, { code: "FORBIDDEN", error: "Forbidden", message: "无权访问该服务器" });
    });
    render(wrap(<DockerPageClient initialServers={[{ id: "srv_1", name: "web-01", host: "10.0.0.1" }]} canManageHubHost={false} />));

    expect(await screen.findAllByText("无权访问该服务器")).toHaveLength(1);
    expect(screen.queryByText("无法连接 Docker API")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新加载" })).toBeInTheDocument();
  });

  it("shows a single SSH diagnosis with a direct link to the selected server on a gateway error", async () => {
    const { ApiError } = await import("@/lib/http/api-client-error");
    vi.mocked(api.get).mockRejectedValue(new ApiError(502, { dockerIssue: "ssh", message: "SSH 连接失败", installHint: "请检查端口" }));
    render(wrap(<DockerPageClient initialServers={[{ id: "srv_1", name: "web", host: "example.test" }]} canManageHubHost={false} />));
    expect(await screen.findAllByText("SSH 连接失败 请检查端口")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "去服务器诊断" })).toHaveAttribute("href", "/servers?serverId=srv_1");
    expect(screen.queryByText(/API Error/)).not.toBeInTheDocument();
  });

  it("manages Docker networks and volumes from the resources panel", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    vi.mocked(api.get).mockImplementation(async (url) => {
      if (url.includes("/api/docker/resources?type=networks&name=bridge")) {
        return { data: { Name: "bridge", Driver: "bridge", Scope: "local" } };
      }
      if (url.includes("/api/docker/resources?type=networks")) {
        return { data: [{ Name: "bridge", Id: "net_1", Driver: "bridge", Scope: "local" }] };
      }
      if (url.includes("/api/docker/resources?type=volumes")) {
        return { data: { Volumes: [{ Name: "cache", Driver: "local", Scope: "local" }] } };
      }
      if (url.includes("stats=")) return {};
      return { data: [runningContainer] };
    });

    render(wrap(<DockerPageClient initialServers={[]} />));

    expect(await screen.findByText("bridge")).toBeInTheDocument();
    expect(screen.getByText("cache")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "查看网络 bridge 的详情" }));
    expect(await screen.findByText("网络: bridge")).toBeInTheDocument();
    // Docker's own networks cannot be removed, so no delete button is offered.
    expect(screen.queryByRole("button", { name: "删除 网络 bridge" })).not.toBeInTheDocument();

    await user.selectOptions(screen.getByRole("combobox"), "volumes");
    await user.type(screen.getByPlaceholderText("名称"), "logs");
    await user.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      "/api/docker/resources",
      { type: "volumes", action: "create", name: "logs", driver: "local" },
    ));

    await user.click(screen.getByRole("button", { name: "删除 数据卷 cache" }));
    expect(confirmSpy).not.toHaveBeenCalled();
    const resourceDialog = await screen.findByRole("dialog", { name: "确认删除 数据卷 cache?" });
    await user.click(within(resourceDialog).getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      "/api/docker/resources",
      { type: "volumes", action: "delete", name: "cache" },
    ));
  });

  it("surfaces Docker action API errors instead of silently ignoring failures", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockRejectedValueOnce(new Error("Docker 权限不足"));

    render(wrap(<DockerPageClient initialServers={[]} />));

    expect(await screen.findByText("web")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "停止" }));
    // Stopping is confirmed first; one click sends nothing.
    expect(api.post).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "确认停止" }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      "/api/docker/containers",
      { id: "container_1234567890", action: "stop" },
    ));
    expect(await screen.findByText("Docker 权限不足")).toBeInTheDocument();
  });

  it("uses an in-app confirmation panel before removing a compose-managed container", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");

    render(wrap(<DockerPageClient initialServers={[]} />));

    expect(await screen.findByText("web")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "删除" }));

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "确认删除容器" })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "确认删除容器" })).toHaveTextContent("即将删除容器 web");
    await user.click(screen.getByRole("button", { name: "取消" }));

    expect(screen.queryByRole("dialog", { name: "确认删除容器" })).not.toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("submits the remove action only after the in-app confirmation", async () => {
    const user = userEvent.setup();

    render(wrap(<DockerPageClient initialServers={[]} />));

    expect(await screen.findByText("web")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "删除" }));
    await user.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      "/api/docker/containers",
      { id: "container_1234567890", action: "remove" },
    ));
  });

  it("opens container logs as an accessible focus-managed dialog", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("stats=")) return {};
      if (url.includes("logs=")) return { data: "server started\nready" };
      return { data: [runningContainer] };
    });

    render(wrap(<DockerPageClient initialServers={[]} />));

    expect(await screen.findByText("web")).toBeInTheDocument();
    const logsButton = screen.getByRole("button", { name: "日志" });
    await user.click(logsButton);

    const dialog = await screen.findByRole("dialog", { name: /容器日志/ });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByText("server started", { exact: false })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "关闭容器日志" })).toHaveFocus());

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: /容器日志/ })).not.toBeInTheDocument();
    await waitFor(() => expect(logsButton).toHaveFocus());
  });

  it("exposes 44px touch targets on header and per-container action buttons (TR-022 R9)", async () => {
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("stats=")) return {};
      return { data: [runningContainer] };
    });

    render(wrap(<DockerPageClient initialServers={[]} />));
    expect(await screen.findByText("web")).toBeInTheDocument();

    const refreshList = screen.getByRole("button", { name: "刷新列表" });
    const refreshStats = screen.getByRole("button", { name: "刷新统计" });
    const autoRefresh = screen.getByRole("button", { name: /统计自动刷新/ });
    expectTouchTarget(refreshList);
    expectTouchTarget(refreshStats);
    expectTouchTarget(autoRefresh);

    const stopButton = screen.getByRole("button", { name: "停止" });
    const restartButton = screen.getByRole("button", { name: "重启" });
    const logsButton = screen.getByRole("button", { name: "日志" });
    const removeButton = screen.getByRole("button", { name: "删除" });
    for (const button of [stopButton, restartButton, logsButton, removeButton]) expectTouchTarget(button);
  });

  it("renders the logs and removal dialogs as mobile bottom sheets (TR-022 R9)", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("stats=")) return {};
      if (url.includes("logs=")) return { data: "server started\nready" };
      return { data: [runningContainer] };
    });

    render(wrap(<DockerPageClient initialServers={[]} />));
    expect(await screen.findByText("web")).toBeInTheDocument();

    // Open the logs dialog and verify the scrollable backdrop is a mobile sheet
    await user.click(screen.getByRole("button", { name: "日志" }));
    const logsDialog = await screen.findByRole("dialog", { name: /容器日志/ });
    expectBottomSheet(logsDialog);
    // Close the logs dialog
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /容器日志/ })).not.toBeInTheDocument());

    // Open the removal dialog and verify the same mobile sheet shape
    await user.click(screen.getByRole("button", { name: "删除" }));
    const removalDialog = screen.getByRole("dialog", { name: "确认删除容器" });
    expectBottomSheet(removalDialog);
    // Confirm/cancel buttons in the removal dialog must hit 44px touch targets
    const cancelButton = screen.getByRole("button", { name: "取消" });
    const confirmButton = screen.getByRole("button", { name: "确认删除" });
    expectTouchTarget(cancelButton);
    expectTouchTarget(confirmButton);
  });
});
