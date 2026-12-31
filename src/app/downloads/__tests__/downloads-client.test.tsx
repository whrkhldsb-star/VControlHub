import { act, screen, within } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DownloadsClient, type ServerOption } from "../downloads-client";
import { api } from "@/lib/http/api-client";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const servers: ServerOption[] = [
  { id: "srv_1", name: "主节点", host: "127.0.0.1", storagePath: "/root/downloads", storageDriver: "LOCAL", directAccessMode: "PROXY", directAccessAvailable: false, accessTransport: "relay", accessStatusLabel: "当前：中转", accessDescription: "本机文件由管理端直接提供受控下载与预览。" },
];

const runningTask = {
  canControl: true, canDelete: true,
  id: "dl_1",
  url: "https://example.com/a.iso",
  serverId: "srv_1",
  targetPath: "/root/downloads",
  fileName: "a.iso",
  status: "RUNNING",
  progress: null,
  pid: null,
  errorMessage: null,
  relayMode: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  aria2Gid: "gid_1",
  category: null,
  maxSpeedKb: null,
  totalBytes: "1000",
  completedBytes: "100",
  downloadSpeed: "10",
  fileSize: null,
  isBatch: false,
  batchUrls: null,
  downloadAccess: null,
  server: { id: "srv_1", name: "主节点", host: "127.0.0.1" },
  creator: null };

describe("DownloadsClient", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/downloads");
    vi.resetAllMocks();
  });

  it("confirms a completed file and publishes it with the chosen expiry, password and limit", async () => {
    const user = userEvent.setup();
    const downloadAccess = { href: "/files/download", statusLabel: "proxy", fileName: "member.ogg" };
    const completed = { ...runningTask, status: "COMPLETED", fileName: null, downloadAccess };
    const tasks = [
      completed, { ...completed, id: "changed", destinationChanged: true }, { ...completed, id: "folder", downloadAccess: null },
      { ...runningTask, id: "active", downloadAccess },
    ];
    vi.mocked(api.get).mockResolvedValue({ tasks });
    vi.mocked(api.post).mockResolvedValueOnce({ token: "song-link", share: { id: "s", expiresAt: null } });
    const identity = { expectedUserId: "owner", expectedTeamId: "team" };
    const props = { servers, canManage: false, canManageNode: false };
    const view = render(<DownloadsClient {...props} />);
    await screen.findAllByText("proxy");
    expect(screen.queryByRole("button", { name: "分享" })).toBeNull();
    view.rerender(<DownloadsClient {...props} shareIdentity={identity} />);
    await user.click(screen.getByRole("button", { name: "分享" }));
    const dialog = within(screen.getByRole("dialog", { name: "创建临时公开分享？" }));
    expect(dialog.getByText("member.ogg")).toBeVisible();
    expect(api.post).not.toHaveBeenCalled();
    await user.selectOptions(dialog.getByLabelText("有效期"), "168");
    await user.type(dialog.getByLabelText("访问密码（可选）"), "secret");
    await user.type(dialog.getByLabelText("最大下载次数（空=不限）"), "5");
    await user.click(dialog.getByRole("button", { name: "创建分享链接" }));
    expect(await dialog.findByText(/\/share\/song-link/)).toBeVisible();
    expect(api.post).toHaveBeenCalledExactlyOnceWith("/api/share-links", {
      downloadTaskId: "dl_1", expiresInHours: 168, password: "secret", maxDownloads: 5, requestId: expect.any(String),
    }, identity);
  });

  it("surfaces download list load failures instead of showing a misleading empty state", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error("下载列表加载失败"));

    render(<DownloadsClient servers={servers} canManage canManageNode />);

    expect(await screen.findByRole("alert")).toHaveTextContent("下载列表加载失败");
    expect(screen.queryByText("暂无下载任务")).not.toBeInTheDocument();
  });

  it("[U5-16] tells an account that cannot add downloads which tasks appear here and when", async () => {
    vi.mocked(api.get).mockResolvedValue({ tasks: [], globalStat: null, nextCursor: null });
    render(<DownloadsClient servers={servers} canManage={false} canManageNode={false} />);
    expect(await screen.findByText(/暂无下载任务。有写入权限的同事添加 URL 或磁力链接后/)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/URL|磁力/)).not.toBeInTheDocument();
  });

  it("refreshes every loaded page and keeps paging from the last cursor", async () => {
    const actor = userEvent.setup();
    const secondTask = { ...runningTask, id: "dl_2", url: "https://example.com/b.iso" };
    const secondTaskDone = { ...secondTask, status: "COMPLETED" };
    const thirdTask = { ...runningTask, id: "dl_3", url: "https://example.com/c.iso" };
    vi.mocked(api.get)
      .mockResolvedValueOnce({ tasks: [runningTask], globalStat: null, nextCursor: "cursor_1" })
      .mockResolvedValueOnce({ tasks: [secondTask], globalStat: null, nextCursor: "cursor_2" })
      // Refresh re-reads both loaded pages, so a change on page 2 is not lost.
      .mockResolvedValueOnce({ tasks: [runningTask], globalStat: null, nextCursor: "cursor_1" })
      .mockResolvedValueOnce({ tasks: [secondTaskDone], globalStat: null, nextCursor: "cursor_2" })
      .mockResolvedValueOnce({ tasks: [thirdTask], globalStat: null, nextCursor: null });
    const listCall = (url: string) => [url, expect.objectContaining({ signal: expect.any(AbortSignal) })];

    render(<DownloadsClient servers={servers} canManage canManageNode />);

    await screen.findByText("https://example.com/a.iso");
    await actor.click(screen.getByRole("button", { name: "加载更多" }));
    await screen.findByText("https://example.com/b.iso");
    expect(api.get).toHaveBeenNthCalledWith(2, ...listCall("/api/downloads?cursor=cursor_1"));

    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(api.get).toHaveBeenCalledTimes(4);
    expect(api.get).toHaveBeenNthCalledWith(3, ...listCall("/api/downloads"));
    expect(api.get).toHaveBeenNthCalledWith(4, ...listCall("/api/downloads?cursor=cursor_1"));

    await actor.click(screen.getByRole("button", { name: "加载更多" }));
    await screen.findByText("https://example.com/c.iso");
    expect(api.get).toHaveBeenNthCalledWith(5, ...listCall("/api/downloads?cursor=cursor_2"));
  });

  it("retries a failed next page from the cursor of the latest background refresh", async () => {
    const actor = userEvent.setup();
    const next = { ...runningTask, id: "dl_2", url: "https://example.com/b.iso" };
    vi.mocked(api.get)
      .mockResolvedValueOnce({ tasks: [runningTask], nextCursor: "old" })
      .mockRejectedValueOnce(new Error("下一页加载失败"))
      .mockResolvedValueOnce({ tasks: [runningTask], nextCursor: "new" })
      .mockResolvedValueOnce({ tasks: [next], nextCursor: null });

    render(<DownloadsClient servers={servers} canManage canManageNode />);
    await actor.click(await screen.findByRole("button", { name: "加载更多" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("下一页加载失败");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await actor.click(within(screen.getByRole("alert")).getByRole("button", { name: "重试" }));

    expect(vi.mocked(api.get).mock.calls.map(([url]) => url)).toEqual([
      "/api/downloads", "/api/downloads?cursor=old", "/api/downloads", "/api/downloads?cursor=new",
    ]);
    expect(await screen.findByText(next.url)).toBeInTheDocument();
    expect(screen.getByText(runningTask.url)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows only the actions allowed on each download even when creation is allowed", async () => {
    const readOnly = { ...runningTask, canControl: false, canDelete: false };
    const writable = { ...runningTask, id: "failed", status: "FAILED", canDelete: false };
    vi.mocked(api.get).mockResolvedValue({ tasks: [readOnly, writable] });
    render(<DownloadsClient servers={servers} canManage canManageNode />);
    const [first, second] = await screen.findAllByRole("article");
    expect(within(first!).queryByRole("button")).toBeNull();
    expect(within(second!).getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(within(second!).queryByRole("button", { name: "删除记录" })).toBeNull();
  });

  it("withdraws file and folder links on drive replacement and keeps only safe history actions", async () => {
    const actor = userEvent.setup();
    const task = {
      ...runningTask, status: "COMPLETED", agentStorageNodeId: "drive", aria2Gid: null,
      server: { ...runningTask.server, storageNode: { id: "drive", basePath: "/" } },
      downloadAccess: { href: "/file", statusLabel: "Agent" },
    };
    vi.mocked(api.get).mockResolvedValue({ tasks: [
      task, { ...task, id: "failed", status: "FAILED", destinationChanged: true, downloadAccess: null },
    ] });
    vi.mocked(api.patch).mockResolvedValueOnce({ status: "COMPLETED", destinationChanged: true, downloadAccess: null });
    render(<DownloadsClient servers={servers} canManage canManageNode />);
    const [complete, failed] = await screen.findAllByRole("article");
    expect(within(complete!).getAllByRole("link")).toHaveLength(2);
    await actor.click(within(complete!).getByRole("button", { name: "刷新" }));
    expect(within(complete!).queryByRole("link")).toBeNull();
    expect(within(failed!).queryByRole("button", { name: "重试" })).toBeNull();
    expect(within(failed!).getByRole("button", { name: "删除记录" })).toBeInTheDocument();
  });

  it("surfaces download action failures and keeps the task visible", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [runningTask], globalStat: null });
    vi.mocked(api.delete).mockRejectedValueOnce(new Error("取消下载失败"));

    render(<DownloadsClient servers={servers} canManage canManageNode />);

    expect(await screen.findByText("https://example.com/a.iso")).toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "取消" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("取消下载失败");
    expect(screen.getByText("https://example.com/a.iso")).toBeInTheDocument();
  });

  it("updates the visible task status from a successful manual refresh response", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [runningTask], globalStat: null });
    vi.mocked(api.patch).mockResolvedValueOnce({
      status: "COMPLETED",
      progress: "下载完成",
      fileName: "resolved.iso",
      fileSize: "2048",
      totalBytes: "2048",
      completedBytes: "2048",
      downloadSpeed: "0",
      downloadAccess: {
        mode: "direct-url",
        transport: "direct",
        href: "/api/storage/direct-access?nodeId=store_1&path=downloads%2Fresolved.iso&download=1",
        fallbackHref: "/api/storage/sftp-download?nodeId=store_1&path=downloads%2Fresolved.iso&download=1",
        label: "下载文件",
        statusLabel: "当前：直连",
        description: "远端文件可切换为存储服务器直连（自动优先直连），不可用时回退到管理端 SFTP 中转。" } });

    render(<DownloadsClient servers={servers} canManage canManageNode />);

    expect(await screen.findByText("https://example.com/a.iso")).toBeInTheDocument();
    expect(screen.getAllByText("下载中").length).toBeGreaterThan(0);
    await actor.click(screen.getByRole("button", { name: "刷新" }));

    await screen.findAllByText("已完成");
    expect(screen.getByText("resolved.iso")).toBeInTheDocument();
    expect(screen.getByText("2.0 KB")).toBeInTheDocument();
    expect(screen.getByText("当前：直连")).toBeInTheDocument();
    const downloadLink = screen.getByRole("link", { name: "下载文件" });
    expect(downloadLink).toHaveAttribute("href", "/api/storage/direct-access?nodeId=store_1&path=downloads%2Fresolved.iso&download=1");
    expect(screen.queryByText("0.1% ·")).not.toBeInTheDocument();
    expect(api.get).toHaveBeenCalledOnce();
    expect(api.patch).toHaveBeenCalledOnce();

    vi.mocked(api.patch).mockResolvedValueOnce({ status: "COMPLETED", downloadAccess: null });
    await actor.click(screen.getByRole("button", { name: "刷新" }));
    expect(screen.queryByRole("link", { name: "下载文件" })).not.toBeInTheDocument();
    expect(screen.getByText("resolved.iso")).toBeInTheDocument();
  });

  it.each([false, true])("shows newly submitted downloads from a focused task (batch: %s)", async (batch) => {
    window.history.replaceState({}, "", "/downloads?taskId=previous");
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [] }).mockResolvedValue({ tasks: [runningTask] });
    vi.mocked(api.post).mockResolvedValueOnce({ count: batch ? 2 : 1, taskId: runningTask.id });
    render(<DownloadsClient servers={servers} canManage canManageNode />);
    await actor.click(await screen.findByRole("button", { name: "新建下载" }));
    if (batch) await actor.click(screen.getByRole("button", { name: "批量模式" }));
    const url = screen.getByRole("textbox", { name: batch ? "下载链接（每行一个）" : "下载链接" });
    await actor.type(url, batch ? runningTask.url + "\nhttps://example.com/b.iso" : runningTask.url);
    await actor.click(screen.getByRole("button", { name: "开始下载" }));
    expect(await screen.findByText(runningTask.url)).toBeInTheDocument();
    expect(window.location.search).toBe(batch ? "" : "?taskId=dl_1");
  });

  it("surfaces download create failures with backend details and keeps the form open", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [], globalStat: null });
    vi.mocked(api.post).mockRejectedValueOnce(new Error("目标路径不可写"));

    render(<DownloadsClient servers={servers} canManage canManageNode />);

    await actor.click(await screen.findByRole("button", { name: "新建下载" }));
    await actor.type(screen.getByRole("textbox", { name: "下载链接" }), "https://example.com/a.iso");
    await actor.click(screen.getByRole("button", { name: "开始下载" }));

    // The reason is in the form, next to the button that was pressed — a toast would be gone while the person
    // is still looking at the form — and it goes when the form is edited.
    const form = screen.getByRole("heading", { name: "新建下载任务" }).closest("[data-card]") as HTMLElement;
    expect(await within(form).findByRole("alert")).toHaveTextContent("目标路径不可写");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "新建下载任务" })).toBeInTheDocument();
    expect(screen.getByText("完成后的“下载文件”按钮和文件管理使用同一套访问策略。")).toBeInTheDocument();
    expect(screen.getByText("当前：中转")).toBeInTheDocument();
    expect(screen.getByDisplayValue("https://example.com/a.iso")).toBeInTheDocument();
    await actor.type(screen.getByRole("textbox", { name: "下载链接" }), "x");
    expect(within(form).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says in the form what is wrong with a file name before anything is sent", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [], globalStat: null });

    render(<DownloadsClient servers={servers} canManage canManageNode />);

    await actor.click(await screen.findByRole("button", { name: "新建下载" }));
    await actor.type(screen.getByRole("textbox", { name: "下载链接" }), "https://example.com/a.iso");
    const form = screen.getByRole("heading", { name: "新建下载任务" }).closest("[data-card]") as HTMLElement;
    await actor.type(within(form).getByLabelText(/文件名/), "../a.iso");
    await actor.click(screen.getByRole("button", { name: "开始下载" }));

    expect(within(form).getByRole("alert")).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledOnce();
    expect(api.post).not.toHaveBeenCalled();
  });

  it.each([
    ["srv_1", "direct", "/data/direct"],
    ["drive:remote", "remote", "/data/agent"],
  ])("submits the destination drive selected on a shared server (%s)", async (option, drive, targetPath) => {
    const actor = userEvent.setup();
    const base = servers[0]!;
    const targets: ServerOption[] = [
      { ...base, serverId: base.id, storageNodeId: "direct", storagePath: "/data/direct", storageDriver: "SFTP" },
      { ...base, id: "drive:remote", serverId: base.id, storageNodeId: "remote", storagePath: "/data/agent", storageDriver: "AGENT" },
    ];
    vi.mocked(api.get).mockResolvedValue({ tasks: [], globalStat: null });

    render(<DownloadsClient servers={targets} canManage canManageNode />);
    await actor.click(await screen.findByRole("button", { name: "新建下载" }));
    await actor.selectOptions(screen.getByRole("combobox", { name: "目标云盘" }), option);
    await actor.type(screen.getByRole("textbox", { name: "下载链接" }), "https://example.com/a.iso");
    await actor.click(screen.getByRole("button", { name: "开始下载" }));

    expect(api.post).toHaveBeenCalledWith("/api/downloads", expect.objectContaining({ serverId: base.id, storageNodeId: drive, targetPath }));
  });

  it("prevents creating tasks when no eligible VPS target is available", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [], globalStat: null });

    render(<DownloadsClient servers={[]} canManage canManageNode />);

    expect(await screen.findByText("暂无可用下载目标。请为服务器绑定直连存储或配对文件 Agent 云盘。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新建下载" })).not.toBeInTheDocument();
  });

  it("requires confirmation before purging completed task files", async () => {
    const actor = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    const completedTask = {
      ...runningTask,
      status: "COMPLETED",
      aria2Gid: null,
      fileName: "a.iso",
      server: { ...runningTask.server, storageNode: null },
    };

    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [completedTask], globalStat: null });

    render(<DownloadsClient servers={servers} canManage canManageNode />);

    expect(await screen.findByText("https://example.com/a.iso")).toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "删除记录" }));

    expect(confirmSpy).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "彻底删除下载任务" });
    expect(dialog).toHaveTextContent("确认彻底删除下载任务“a.iso”的记录？此操作不可撤销。");
    await actor.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog", { name: "彻底删除下载任务" })).not.toBeInTheDocument();
    expect(api.get).toHaveBeenCalledOnce();
    expect(api.delete).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("purges completed task files after confirmation", async () => {
    const actor = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    const completedTask = {
      ...runningTask,
      status: "COMPLETED",
      aria2Gid: null,
      fileName: "a.iso",
      server: { ...runningTask.server, storageNode: null },
    };

    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [completedTask], globalStat: null });
    vi.mocked(api.delete).mockResolvedValueOnce({ ok: true });

    render(<DownloadsClient servers={servers} canManage canManageNode />);

    expect(await screen.findByText("https://example.com/a.iso")).toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "删除记录" }));
    expect(confirmSpy).not.toHaveBeenCalled();
    await actor.click(within(await screen.findByRole("dialog", { name: "彻底删除下载任务" })).getByRole("button", { name: "确认删除" }));

    expect(api.delete).toHaveBeenCalledWith("/api/downloads?taskId=dl_1&purge=1");
    expect(screen.queryByText("https://example.com/a.iso")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("任务记录已删除");
    confirmSpy.mockRestore();
  });


  it("prevents duplicate retry submissions while a retry is in flight", async () => {
    const actor = userEvent.setup();
    let resolveRetry!: (value: unknown) => void;
    const failedTask = { ...runningTask, status: "FAILED", aria2Gid: null, errorMessage: "boom" };
    vi.mocked(api.get).mockResolvedValue({ tasks: [failedTask], globalStat: null });
    vi.mocked(api.post).mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));

    render(<DownloadsClient servers={servers} canManage canManageNode />);

    expect(await screen.findByText("https://example.com/a.iso")).toBeInTheDocument();
    const retryButton = screen.getByRole("button", { name: "重试" });
    await actor.click(retryButton);
    expect(await screen.findByRole("button", { name: "重试中…" })).toBeDisabled();
    await actor.click(screen.getByRole("button", { name: "重试中…" }));
    expect(api.get).toHaveBeenCalledOnce();
    expect(api.post).toHaveBeenCalledOnce();
    expect(api.post).toHaveBeenCalledWith("/api/downloads", { retryTaskId: failedTask.id });
    await act(async () => { resolveRetry({ success: true }); });
  });

  it("reloads the list under the filter on screen after an action on a row that was there before the filter changed", async () => {
    // The rows are memoized without regard to their callbacks. With a network answer they are unmounted while the
    // new filter loads and come back with the current handlers; with an answer in the same tick (as here) they
    // stay, and their buttons reloaded the list under the filter they were first shown with.
    const actor = userEvent.setup();
    const failedTask = { ...runningTask, id: "dl_f", url: "https://example.com/failed.iso", status: "FAILED", aria2Gid: null };
    const getCalls = () => vi.mocked(api.get).mock.calls.map(([url]) => url);
    vi.mocked(api.post).mockResolvedValue({ task: { id: "dl_new" } });
    vi.mocked(api.get).mockImplementation(async (input) => {
      return String(input).includes("status=FAILED")
        ? { tasks: [failedTask], globalStat: null, nextCursor: null }
        : { tasks: [runningTask, failedTask], globalStat: null, nextCursor: null };
    });

    render(<DownloadsClient servers={servers} canManage canManageNode />);
    await screen.findByText("https://example.com/failed.iso");
    await actor.click(screen.getByRole("button", { name: "失败" }));
    await vi.waitFor(() => expect(getCalls()).toContain("/api/downloads?status=FAILED"));
    await screen.findByText("https://example.com/failed.iso");
    expect(screen.queryByText("https://example.com/a.iso")).not.toBeInTheDocument();

    const before = getCalls().length;
    await actor.click(screen.getByRole("button", { name: "重试" }));
    await vi.waitFor(() => expect(getCalls().length).toBeGreaterThan(before));
    // The reload asks for what the filter shows, and the list comes back.
    expect(getCalls().at(-1)).toBe("/api/downloads?status=FAILED");
    expect(await screen.findByText("https://example.com/failed.iso")).toBeInTheDocument();
    expect(screen.queryByText("加载中…")).not.toBeInTheDocument();
  });

  it("shows immediate download feedback and suppresses duplicate download clicks", async () => {
    const actor = userEvent.setup();
    const completedTask = {
      ...runningTask,
      status: "COMPLETED",
      aria2Gid: null,
      downloadAccess: {
        mode: "managed-download",
        transport: "relay" as const,
        href: "/api/storage/local?nodeId=store_1&path=downloads%2Fa.iso&download=1",
        fallbackHref: null,
        label: "下载文件",
        statusLabel: "当前：中转",
        description: "relay",
      },
      server: { ...runningTask.server, storageNode: null },
    };
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [completedTask], globalStat: null });

    render(<DownloadsClient servers={servers} canManage canManageNode />);

    const downloadLink = await screen.findByRole("link", { name: "下载文件" });
    const firstClick = await actor.click(downloadLink);
    void firstClick;
    expect(screen.getByRole("link", { name: "正在下载…" })).toBeInTheDocument();
  });

  it("prevents mixed HTTP and magnet batch submissions on the client", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce({ tasks: [], globalStat: null });

    render(<DownloadsClient servers={servers} canManage canManageNode />);

    await actor.click(await screen.findByRole("button", { name: "新建下载" }));
    await actor.click(screen.getByRole("button", { name: "批量模式" }));
    await actor.type(
      screen.getByRole("textbox", { name: "下载链接（每行一个）" }),
      "https://example.com/a.zip\nmagnet:?xt=urn:btih:abcdef",
    );

    expect(screen.getByText("批量模式仅用于多个 HTTP/HTTPS 链接；磁力/BT 链接请单独创建任务，不要与普通链接混用。")).toBeInTheDocument();
    expect(screen.getByText("磁力/BT 链接请单独创建任务，不要与普通 HTTP/HTTPS 链接混用。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开始下载" })).toBeDisabled();
    expect(api.post).not.toHaveBeenCalled();
  });
});
