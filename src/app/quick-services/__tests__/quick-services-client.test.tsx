import { type ReactElement } from "react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QuickServicesClient } from "../quick-services-client";
import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { expectBottomSheet, expectTouchTarget } from "@/test/ui-assertions";

const render = (ui: ReactElement) => renderWithI18n(ui, { locale: "zh" });
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }), useSearchParams: () => null }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const catalogResponse = {
  catalog: [
    {
      slug: "alist",
      name: "AList",
      category: "storage",
      icon: "📁",
      description: "File list",
      image: "xhofe/alist:latest",
      defaultPort: 5244,
      internalPort: 5244,
      path: "/",
      envKeyCount: 2,
      volumesJson: [{ host: "/opt/alist/data", container: "/opt/alist/data" }],
      extraPorts: [],
      status: "running",
      id: "service_1",
      containerId: "container_1",
      port: 5244,
      error: null,
      source: "local",
    },
  ],
  remoteCatalog: [],
  usedPorts: [5244],
  publicHost: "203.0.113.59",
};

const availableCatalogResponse = {
  catalog: [
    {
      slug: "alist",
      name: "AList",
      category: "storage",
      icon: "📁",
      description: "File list",
      image: "xhofe/alist:latest",
      defaultPort: 5244,
      internalPort: 5244,
      path: "/",
      envKeyCount: 2,
      volumesJson: [{ host: "/opt/alist/data", container: "/opt/alist/data" }],
      extraPorts: [],
      status: "available",
      id: null,
      containerId: null,
      port: null,
      error: null,
      source: "local",
    },
  ],
  remoteCatalog: [],
  usedPorts: [],
    servers: [],
    selectedServerId: "",
    setSelectedServerId: vi.fn(),
  publicHost: "203.0.113.59",
};

const sourcesResponse = {
  sources: [
    {
      id: "src_1",
      name: "linuxserver",
      displayName: "LinuxServer.io",
      url: "https://example.com/apps.json",
      type: "json",
      enabled: true,
      lastSyncStatus: "success",
      lastSyncAt: "2026-01-01T00:00:00.000Z",
      lastSyncError: null,
      syncCount: 3,
    },
  ],
};

function mockInitialLoads() {
  vi.mocked(api.get)
    .mockResolvedValueOnce(catalogResponse)
    .mockResolvedValueOnce(sourcesResponse);
}

describe("QuickServicesClient", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/quick-services");
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it("keeps the target node selectable when the chosen node cannot be loaded", async () => {
    // A Windows machine, or one that is offline: the whole page used to be replaced by the error, and "retry" asked the
    // same node again, so only a reload (back to the hub host) got out.
    vi.mocked(api.get)
      .mockResolvedValueOnce({ ...availableCatalogResponse, servers: [{ id: "srv_win", name: "win-box", host: "10.0.0.9" }] })
      .mockResolvedValueOnce(sourcesResponse)
      .mockRejectedValueOnce(new Error("Quick services need a Linux node"));

    render(<QuickServicesClient canManage canManageHubHost />);
    const user = userEvent.setup();
    await user.selectOptions(await screen.findByLabelText("部署服务器"), "srv_win");

    expect(await screen.findByText("Quick services need a Linux node")).toBeInTheDocument();
    const select = screen.getByLabelText("部署服务器");
    await user.selectOptions(select, "");
    await waitFor(() => expect(select).toHaveValue(""));
  });

  it("says why an install failed when its failure notice leads here, with the task", async () => {
    // The notice itself never carries Docker's text; the page reads the job's reason for the person who opens it.
    mockInitialLoads();
    const jobStateReader = vi.fn(async () => [{ id: "j7", status: "failed" as const, action: "install", slug: "alist", error: "port is already allocated" }]);
    render(<QuickServicesClient canManage canManageHubHost failedInstall={{ slug: "alist", taskId: "job:j7" }} jobStateReader={jobStateReader} />);
    const notice = await screen.findByTestId("quick-service-failed-install");
    expect(within(notice).getByText("AList 网盘 安装失败")).toBeInTheDocument();
    expect(within(notice).getByText("port is already allocated")).toBeInTheDocument();
    expect(within(notice).getByRole("link", { name: "查看任务中心" })).toHaveAttribute("href", "/operation-tasks?task=job%3Aj7");
    expect(jobStateReader).toHaveBeenCalledWith(["j7"], expect.any(AbortSignal));
  });

  it("follows a queued install on the Installed tab, where its card waits for the worker", async () => {
    vi.mocked(api.post).mockResolvedValue({ success: true, queued: true, jobId: "j8", taskId: "job:j8", status: "PENDING" });
    vi.mocked(api.get).mockImplementation(async (path) => {
      if (path.startsWith("/api/quick-services/check-port")) return { available: true, usedBy: null };
      if (path.startsWith("/api/quick-services")) return availableCatalogResponse;
      return sourcesResponse;
    });
    const jobStateReader = vi.fn(async () => [{ id: "j8", status: "pending" as const, action: "install", slug: "alist", error: null }]);
    render(<QuickServicesClient canManage canManageHubHost jobStateReader={jobStateReader} />);
    const user = userEvent.setup();
    await user.click((await screen.findAllByRole("button", { name: "一键安装" }))[0]!);
    const next = await screen.findByRole("button", { name: "下一步" });
    await waitFor(() => expect(next).toBeEnabled());
    await user.click(next);
    await user.click(await screen.findByRole("button", { name: "确认安装" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: /已安装/ })).toHaveAttribute("aria-selected", "true"));
    // No service row exists yet: the app is shown as queued, waiting for the worker, with its task.
    expect(await screen.findByText("等待后台任务开始…")).toBeInTheDocument();
    expect(screen.getAllByText("已排队").length).toBeGreaterThan(0);
  });

  it("freezes the chosen community item and requires a second confirmation with the retained target and port", async () => {
    const user = userEvent.setup();
    const target = { id: "node-a", name: "Fixture node", host: "fixture.invalid" };
    const posts = () => vi.mocked(api.post).mock.calls.map(([, body]) => body);
    let version = 1;
    let reads = 0;
    vi.mocked(api.post).mockRejectedValueOnce(new ApiError(409, { reviewChanged: true })).mockResolvedValue({ success: true });
    vi.mocked(api.get).mockImplementation(async (url) => {
      if (String(url).includes("check-port")) return { available: true };
      if (String(url).includes("app-sources")) return sourcesResponse;
      reads++;
      return { ...availableCatalogResponse, servers: [target], catalog: [{ ...availableCatalogResponse.catalog[0], status: "installing" }],
        remoteCatalog: [{ ...availableCatalogResponse.catalog[0], slug: "demo", name: "Demo", source: "Fixture", revision: `v${version}`, image: `fixture/demo:${version}` }] };
    });
    render(<QuickServicesClient canManage canManageHubHost requestedServer={target.id} />);
    await user.click(await screen.findByRole("tab", { name: /社区推荐/ }));
    await user.click(screen.getByRole("button", { name: "一键安装" }));
    const port = await screen.findByRole("spinbutton");
    fireEvent.change(port, { target: { value: "8181" } });
    const beforeRefresh = reads;
    version = 2;
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(reads).toBeGreaterThan(beforeRefresh));
    const next = screen.getByRole("button", { name: "下一步" });
    await waitFor(() => expect(next).toBeEnabled());
    await user.click(next);
    const preview = () => screen.getByRole("dialog", { name: "确认安装配置" });
    // Fetched when it is first opened, which may be here.
    expect(await screen.findByRole("dialog", { name: "确认安装配置" })).toHaveTextContent("fixture/demo:1");
    await user.click(within(preview()).getByRole("button", { name: "确认安装" }));
    await waitFor(() => expect(preview()).toHaveTextContent("fixture/demo:2"));
    expect(preview()).toHaveTextContent("应用配置已变更");
    expect(preview()).toHaveTextContent(target.name);
    expect(preview()).toHaveTextContent("8181");
    const selected = { slug: "demo", customPort: 8181, serverId: target.id };
    expect(posts()).toEqual([{ ...selected, revision: "v1" }]);
    await user.click(within(preview()).getByRole("button", { name: "确认安装" }));
    expect(posts()).toEqual([{ ...selected, revision: "v1" }, { ...selected, revision: "v2" }]);
  });

  it.each([
    { status: 401, changeTarget: false }, { status: 403, changeTarget: true },
  ])("stops polling an installing catalog after HTTP $status and recovers on explicit retry or target change", async ({ status, changeTarget }) => {
    const target = { id: "node-b", name: "Second node", host: "node-b.invalid" };
    const installing = { ...catalogResponse, servers: [target], catalog: catalogResponse.catalog.map(row => ({ ...row, status: "installing" })), remoteCatalog: [] };
    let resolveOld!: (data: typeof installing) => void;
    const reads = vi.fn().mockResolvedValueOnce(installing)
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockRejectedValueOnce(new ApiError(status, { message: "Catalog access changed" }))
      .mockResolvedValueOnce(installing).mockResolvedValue({ ...availableCatalogResponse, servers: [target] });
    vi.mocked(api.get).mockImplementation(async url => String(url).includes("app-sources") ? sourcesResponse : reads(String(url)));
    vi.useFakeTimers();
    await act(async () => { render(<QuickServicesClient canManage canManageHubHost />); });
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await tick(3_000); // One request is still in flight when the next one is denied.
    await tick(3_000);
    expect(screen.getByText("Catalog access changed")).toBeInTheDocument();
    await act(async () => { resolveOld(installing); });
    fireEvent(document, new Event("visibilitychange"));
    await tick(12_000);
    expect(reads).toHaveBeenCalledTimes(3);
    await act(async () => {
      if (changeTarget) fireEvent.change(screen.getByLabelText("部署服务器"), { target: { value: target.id } });
      else fireEvent.click(screen.getByRole("button", { name: "重试" }));
    });
    expect(reads).toHaveBeenCalledTimes(4);
    expect(reads).toHaveBeenLastCalledWith(changeTarget ? `/api/quick-services?serverId=${target.id}` : "/api/quick-services");
    await tick(3_000);
    expect(reads).toHaveBeenCalledTimes(5);
    await tick(9_000);
    expect(reads).toHaveBeenCalledTimes(5);
  });

  it("opens on local picks so the built-in catalog is immediately useful", async () => {
    vi.mocked(api.get)
      .mockResolvedValueOnce(availableCatalogResponse)
      .mockResolvedValueOnce(sourcesResponse);

    render(<QuickServicesClient canManage canManageHubHost />);

    expect(await screen.findByRole("tab", { name: /本地精选/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("button", { name: "一键安装" }).length).toBeGreaterThan(0);
    expect(screen.queryByText(/请先在“应用源”中同步数据/)).not.toBeInTheDocument();
  });

  it("surfaces app-source load failures without hiding the built-in catalog", async () => {
    vi.mocked(api.get)
      .mockResolvedValueOnce(availableCatalogResponse)
      .mockRejectedValueOnce(new Error("source API unavailable"));

    render(<QuickServicesClient canManage canManageHubHost />);
    expect(await screen.findByRole("alert")).toHaveTextContent("source API unavailable");
    expect(screen.getAllByRole("button", { name: "一键安装" }).length).toBeGreaterThan(0);
  });

  it("chooses the deployment target before installation and repeats it in confirmation", async () => {
    const user = userEvent.setup();
    const responseWithServer = {
      ...availableCatalogResponse,
      servers: [{ id: "server-remote", name: "Production VPS", host: "203.0.113.20" }],
    };
    vi.mocked(api.get)
      .mockResolvedValueOnce(responseWithServer)
      .mockResolvedValueOnce(sourcesResponse)
      .mockResolvedValueOnce(responseWithServer)
      .mockResolvedValueOnce(sourcesResponse)
      .mockResolvedValueOnce({ available: true, usedBy: null });

    render(<QuickServicesClient canManage canManageHubHost />);

    const targetSelect = await screen.findByRole("combobox", { name: "部署服务器" });
    const firstInstall = screen.getAllByRole("button", { name: "一键安装" })[0]!;
    expect(targetSelect.compareDocumentPosition(firstInstall) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.selectOptions(targetSelect, "server-remote");
    await screen.findByText("Production VPS");
    await user.click(screen.getAllByRole("button", { name: "一键安装" })[0]!);

    const dialog = await screen.findByRole("dialog", { name: "安装 AList 网盘" });
    expect(dialog).toHaveTextContent("部署服务器：Production VPS");
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(
        "/api/quick-services/check-port?port=5244&serverId=server-remote",
        { signal: expect.any(AbortSignal) },
      );
    });
  });

  it("opens an in-app confirmation dialog before uninstalling a service", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    mockInitialLoads();

    render(<QuickServicesClient canManage canManageHubHost />);
    await user.click(await screen.findByRole("tab", { name: /已安装/ }));
    // Nothing lies over the page before somebody asks for a dialog.
    expect(document.querySelector("[data-modal-overlay]")).toBeNull();
    await user.click(screen.getByRole("button", { name: "卸载" }));

    expect(confirmSpy).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "确认卸载快捷服务" });
    expect(dialog).toHaveTextContent("AList");
    expect(within(dialog).getByLabelText(/同时删除数据目录/)).not.toBeChecked();

    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog", { name: "确认卸载快捷服务" })).not.toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalled();
  });

  it("confirms uninstall through the existing quick-service DELETE endpoint", async () => {
    const user = userEvent.setup();
    mockInitialLoads();
    vi.mocked(api.delete).mockResolvedValueOnce({ success: true, queued: true, taskId: "job:job_qs_1" });
    vi.mocked(api.get).mockResolvedValueOnce(catalogResponse);

    render(<QuickServicesClient canManage canManageHubHost />);
    await user.click(await screen.findByRole("tab", { name: /已安装/ }));
    await user.click(screen.getByRole("button", { name: "卸载" }));
    await user.click(await screen.findByRole("button", { name: "确认卸载" }));

    await waitFor(() => {
      expect(api.delete).toHaveBeenCalledWith("/api/quick-services/alist", {
        body: JSON.stringify({ deleteVolumes: false, serverId: null }),
      });
    });
    expect(await screen.findByText(/卸载已排队（job:job_qs_1），数据目录将保留/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看任务中心" })).toHaveAttribute("href", "/operation-tasks?task=job%3Ajob_qs_1");
  });

  it("confirms uninstall with optional service data directory removal", async () => {
    const user = userEvent.setup();
    mockInitialLoads();
    vi.mocked(api.delete).mockResolvedValueOnce({ success: true, queued: true, taskId: "job:job_qs_2" });
    vi.mocked(api.get).mockResolvedValueOnce(catalogResponse);

    render(<QuickServicesClient canManage canManageHubHost />);
    await user.click(await screen.findByRole("tab", { name: /已安装/ }));
    await user.click(screen.getByRole("button", { name: "卸载" }));
    const dialog = await screen.findByRole("dialog", { name: "确认卸载快捷服务" });
    await user.click(within(dialog).getByLabelText(/同时删除数据目录/));
    await user.click(within(dialog).getByRole("button", { name: "确认卸载" }));

    await waitFor(() => {
      expect(api.delete).toHaveBeenCalledWith("/api/quick-services/alist", {
        body: JSON.stringify({ deleteVolumes: true, serverId: null }),
      });
    });
    expect(await screen.findByText(/卸载并删除数据目录已排队（job:job_qs_2）/)).toBeInTheDocument();
  });

  it("exposes a visible label for the catalog search instead of relying on placeholder text", async () => {
    const user = userEvent.setup();
    mockInitialLoads();

    render(<QuickServicesClient canManage canManageHubHost />);

    const searchBox = await screen.findByRole("searchbox", { name: "搜索快捷服务" });
    expect(searchBox).toHaveAttribute("placeholder", "应用名称、描述、镜像…");
    await user.type(searchBox, "alist");
    expect(searchBox).toHaveValue("alist");
  });

  it("shows an update action with a configuration preview before calling the update endpoint", async () => {
    const user = userEvent.setup();
    mockInitialLoads();
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true, queued: true, taskId: "job:job_qs_3" });
    vi.mocked(api.get).mockResolvedValueOnce(catalogResponse);

    render(<QuickServicesClient canManage canManageHubHost />);
    await user.click(await screen.findByRole("tab", { name: /已安装/ }));
    await user.click(screen.getByRole("button", { name: "更新" }));

    const dialog = await screen.findByRole("dialog", { name: "确认更新配置" });
    expect(dialog).toHaveTextContent("xhofe/alist:latest");
    expect(dialog).toHaveTextContent("容器 5244 → 宿主机 5244");
    expect(dialog).toHaveTextContent("/opt/alist/data → /opt/alist/data");
    expect(api.patch).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "确认更新" }));

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith("/api/quick-services/alist", { action: "update", serverId: null });
    });
    expect(await screen.findByText(/更新已排队（job:job_qs_3），后台将拉取镜像并重建容器/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看任务中心" })).toHaveAttribute("href", "/operation-tasks?task=job%3Ajob_qs_3");
  });

  it("cancels install from the configuration preview without creating a service", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get)
      .mockResolvedValueOnce(availableCatalogResponse)
      .mockResolvedValueOnce(sourcesResponse)
      .mockResolvedValueOnce({ available: true, usedBy: null });

    render(<QuickServicesClient canManage canManageHubHost />);
    await user.click(await screen.findByRole("tab", { name: /本地精选/ }));
    await user.click(screen.getAllByRole("button", { name: "一键安装" })[0]!);
    await waitFor(() => expect(screen.getByText("可用")).toBeInTheDocument());
    expect(screen.getByText("安装前配置预览")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "下一步" }));

    const dialog = await screen.findByRole("dialog", { name: "确认安装配置" });
    expect(dialog).toHaveTextContent("环境变量：2 个键");
    await user.click(within(dialog).getByRole("button", { name: "取消" }));

    expect(screen.queryByRole("dialog", { name: "确认安装配置" })).not.toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("confirms install only after the configuration preview", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get)
      .mockResolvedValueOnce(availableCatalogResponse)
      .mockResolvedValueOnce(sourcesResponse)
      .mockResolvedValueOnce({ available: true, usedBy: null })
      .mockResolvedValueOnce(catalogResponse);
    vi.mocked(api.post).mockResolvedValueOnce({ success: true, queued: true, taskId: "job:job_qs_4" });

    render(<QuickServicesClient canManage canManageHubHost />);
    await user.click(await screen.findByRole("tab", { name: /本地精选/ }));
    await user.click(screen.getAllByRole("button", { name: "一键安装" })[0]!);
    await waitFor(() => expect(screen.getByText("可用")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "下一步" }));

    const dialog = await screen.findByRole("dialog", { name: "确认安装配置" });
    expect(dialog).toHaveTextContent("公开端口不会经过 VControlHub 登录鉴权");
    expect(api.post).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "确认安装" }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith("/api/quick-services", { slug: "alist", customPort: 5244, serverId: null });
    });
    expect(await screen.findByText(/AList 网盘 安装已排队（job:job_qs_4）/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看任务中心" })).toHaveAttribute("href", "/operation-tasks?task=job%3Ajob_qs_4");
  });

  it("uses an in-app confirmation before deleting an app source", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    mockInitialLoads();

    render(<QuickServicesClient canManage canManageHubHost />);
    await screen.findByText(/最近同步：LinuxServer/);
    await user.click(screen.getByRole("tab", { name: /^应用源/ }));
    await user.click(screen.getByRole("button", { name: "删除" }));

    expect(confirmSpy).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "确认删除应用源" });
    expect(dialog).toHaveTextContent("LinuxServer.io");

    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog", { name: "确认删除应用源" })).not.toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalled();
  });

  it("confirms app source deletion through the existing DELETE endpoint", async () => {
    const user = userEvent.setup();
    mockInitialLoads();
    vi.mocked(api.delete).mockResolvedValueOnce({});
    vi.mocked(api.get)
      .mockResolvedValueOnce({ sources: [] })
      .mockResolvedValueOnce(catalogResponse);

    render(<QuickServicesClient canManage canManageHubHost />);
    await screen.findByText(/最近同步：LinuxServer/);
    await user.click(screen.getByRole("tab", { name: /^应用源/ }));
    await user.click(screen.getByRole("button", { name: "删除" }));
    await user.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
    expect(api.delete).toHaveBeenCalledWith("/api/app-sources?sourceId=src_1");
    });
    expect(await screen.findByText("源已删除")).toBeInTheDocument();
  });

  it("does not render a fake # access link when no service access URL can be built", async () => {
    vi.mocked(api.get)
      .mockResolvedValueOnce({ ...catalogResponse, publicHost: "" })
      .mockResolvedValueOnce(sourcesResponse);
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, hostname: "" } as Location);

    render(<QuickServicesClient canManage canManageHubHost />);

    await screen.findByText(/最近同步：LinuxServer/);
    expect(screen.queryByRole("link", { name: /访问.*未配置访问入口/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /.*访问入口，公开直连端口/ })).not.toBeInTheDocument();
    expect(document.querySelector('a[href="#"]')).not.toBeInTheDocument();
  });

  it("shows a public direct-port access link for running services", async () => {
    mockInitialLoads();

    render(<QuickServicesClient canManage canManageHubHost />);
    await userEvent.click(await screen.findByRole("tab", { name: /已安装/ }));

    const accessLink = await screen.findByRole("link", { name: "访问 AList 网盘（公网端口直连）" });
    expect(accessLink).toHaveAttribute("href", "http://203.0.113.59:5244/");
    expect(accessLink).toHaveAttribute("title", expect.stringContaining("不经过 VControlHub 登录验证"));
    expect(await screen.findByText("公网端口直连")).toBeInTheDocument();
  });

  it("renders the uninstall confirm dialog as a mobile bottom sheet with 44px touch targets (TR-022 R10)", async () => {
    const user = userEvent.setup();
    mockInitialLoads();

    render(<QuickServicesClient canManage canManageHubHost />);
    await user.click(await screen.findByRole("tab", { name: /已安装/ }));
    await user.click(screen.getByRole("button", { name: "卸载" }));

    const dialog = await screen.findByRole("dialog", { name: "确认卸载快捷服务" });
    expectBottomSheet(dialog);
    const cancelButton = screen.getByRole("button", { name: "取消" });
    const confirmButton = screen.getByRole("button", { name: "确认卸载" });
    expectTouchTarget(cancelButton);
    expectTouchTarget(confirmButton);
    const footer = cancelButton.parentElement as HTMLElement;
    expect(footer.className).toMatch(/flex-col-reverse/);
    expect(footer.className).toMatch(/sm:flex-row/);
  });

  it("renders the install/update config preview dialog as a mobile bottom sheet (TR-022 R10)", async () => {
    const user = userEvent.setup();
    mockInitialLoads();

    render(<QuickServicesClient canManage canManageHubHost />);
    await user.click(await screen.findByRole("tab", { name: /已安装/ }));
    await user.click(screen.getByRole("button", { name: "更新" }));

    const dialog = await screen.findByRole("dialog", { name: "确认更新配置" });
    expectBottomSheet(dialog);
    const cancelButton = within(dialog).getByRole("button", { name: "取消" });
    const confirmButton = within(dialog).getByRole("button", { name: "确认更新" });
    expectTouchTarget(cancelButton);
    expectTouchTarget(confirmButton);
    const footer = cancelButton.parentElement as HTMLElement;
    expect(footer.className).toMatch(/flex-col-reverse/);
    expect(footer.className).toMatch(/sm:flex-row/);
  });

  it("renders the app-source delete confirm dialog as a mobile bottom sheet (TR-022 R10)", async () => {
    const user = userEvent.setup();
    mockInitialLoads();

    render(<QuickServicesClient canManage canManageHubHost />);
    await screen.findByText(/最近同步：LinuxServer/);
    await user.click(screen.getByRole("tab", { name: /^应用源/ }));
    await user.click(screen.getByRole("button", { name: "删除" }));

    const dialog = await screen.findByRole("dialog", { name: "确认删除应用源" });
    expectBottomSheet(dialog);
    const cancelButton = within(dialog).getByRole("button", { name: "取消" });
    const confirmButton = within(dialog).getByRole("button", { name: "确认删除" });
    expectTouchTarget(cancelButton);
    expectTouchTarget(confirmButton);
    const footer = cancelButton.parentElement as HTMLElement;
    expect(footer.className).toMatch(/flex-col-reverse/);
    expect(footer.className).toMatch(/sm:flex-row/);
  });

  describe("hub-host target visibility", () => {
    /**
     * The hub host is the control plane's own Docker daemon, and the API now
     * answers 403 for a non-platform-manager. If the option were still offered,
     * a tenant operator would land on it by default (the initial state is "")
     * and see an error instead of their own nodes, so the UI has to hide it and
     * pick one of their servers once the list arrives.
     */
    const withServers = {
      ...catalogResponse,
      servers: [
        { id: "srv_a", name: "team-a-vps", host: "10.0.0.1" },
        { id: "srv_b", name: "team-a-db", host: "10.0.0.2" },
      ],
    };

    it("hides the hub host from a tenant operator and selects their first server", async () => {
      vi.mocked(api.get)
        .mockResolvedValueOnce(withServers)
        .mockResolvedValueOnce(sourcesResponse)
        .mockResolvedValue(withServers);

      render(<QuickServicesClient canManage canManageHubHost={false} />);

      const select = await screen.findByRole("combobox", { name: "部署服务器" });
      await waitFor(() => expect((select as HTMLSelectElement).value).toBe("srv_a"));
      expect(within(select).queryByRole("option", { name: /本机/ })).toBeNull();
    });

    it("offers the hub host to a platform manager", async () => {
      vi.mocked(api.get)
        .mockResolvedValueOnce(withServers)
        .mockResolvedValueOnce(sourcesResponse)
        .mockResolvedValue(withServers);

      render(<QuickServicesClient canManage canManageHubHost />);

      const select = await screen.findByRole("combobox", { name: "部署服务器" });
      expect(within(select).getByRole("option", { name: /本机/ })).toBeTruthy();
      expect((select as HTMLSelectElement).value).toBe("");
    });
  });

  it("moves a customer operator to their own node instead of the hub host", async () => {
    vi.mocked(api.get)
      .mockResolvedValueOnce({ ...catalogResponse, catalog: [], hubHostDenied: true, servers: [{ id: "server-remote", name: "Production VPS", host: "203.0.113.20" }] })
      .mockResolvedValueOnce({ ...catalogResponse, servers: [{ id: "server-remote", name: "Production VPS", host: "203.0.113.20" }], selectedServerId: "server-remote" });

    render(<QuickServicesClient canManage canManageHubHost={false} />);

    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/api/quick-services?serverId=server-remote"));
    expect(api.get).not.toHaveBeenCalledWith("/api/app-sources?includeApps=false");
    expect(screen.getByRole("combobox", { name: /部署服务器|Target server/ })).toHaveValue("server-remote");
    expect(screen.queryByText(/应用源|App sources/)).not.toBeInTheDocument();
  });
});

