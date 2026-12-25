import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { MORE_ACTIONS } from "@/test/row-actions";
import { BidirectionalSyncPanel } from "../bidirectional-sync-panel";

const servers = [
  { id: "server-a", name: "Source", host: "10.0.0.1" },
  { id: "server-b", name: "Target", host: "10.0.0.2" },
];

/** A row shows one action; the others are in its "⋯" menu. */
async function rowMenuItem(name: string | RegExp) {
  fireEvent.click(await screen.findByRole("button", { name: MORE_ACTIONS }));
  return screen.findByRole("menuitem", { name });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("BidirectionalSyncPanel", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    document.cookie = "csrf_token=test-token";
  });

  it.each([true, false])("explains zero available servers for canManage=%s and still lists jobs", async (canManage) => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(jsonResponse({ jobs: [{ id: "existing", name: "Existing job", status: "READY", sourceServer: servers[0], targetServer: servers[1] }] }));
    renderWithI18n(<BidirectionalSyncPanel canManage={canManage} servers={[]} />);
    expect(await screen.findByText("Existing job")).toBeVisible();
    expect(screen.getByText(canManage ? "请先添加至少一台服务器。" : /你可以查看任务和报告/)).toBeVisible();
    if (!canManage) expect(screen.queryByText(/请先添加/)).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/.+/)).not.toBeInTheDocument();
    expect(screen.queryAllByRole("combobox")).toHaveLength(canManage ? 1 : 0);
  });

  it("loads the job list once on mount", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(jsonResponse({ jobs: [] }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

    expect(await screen.findByText("暂无同步任务")).toBeVisible();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "/api/sync-jobs",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("keeps following the running page when an older refresh finishes late", async () => {
    const previous = Promise.withResolvers<Response>();
    const job = { id: "second", name: "Copy in progress", status: "RUNNING", sourceServer: servers[0], targetServer: servers[1] };
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(jsonResponse({ jobs: [], nextCursor: "more" }))
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(jsonResponse({ jobs: [job] }))
      .mockResolvedValueOnce(jsonResponse({ jobs: [{ ...job, status: "IDLE", name: "Copy done" }] }));
    renderWithI18n(<BidirectionalSyncPanel canManage={false} servers={servers} />);
    const next = await screen.findByRole("button", { name: "下一页同步任务" });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    vi.useFakeTimers();
    try {
      await act(async () => { fireEvent.click(next); });
      expect(screen.getByText("Copy in progress")).toBeVisible();
      await act(async () => { previous.resolve(jsonResponse({ jobs: [] })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(globalThis.fetch).toHaveBeenCalledTimes(4);
      expect(screen.getByText("Copy done")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("creates through the unified API client and refreshes the list", async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(jsonResponse({ jobs: [] }))
      .mockResolvedValueOnce(jsonResponse({ job: { id: "job-1" } }, 201))
      .mockResolvedValueOnce(jsonResponse({ jobs: [] }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);
    await screen.findByText("暂无同步任务");

    fireEvent.click(screen.getByRole("button", { name: "创建同步任务" }));
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(3));

    const [, createInit] = vi.mocked(globalThis.fetch).mock.calls[1] ?? [];
    expect(createInit).toEqual(expect.objectContaining({ method: "POST" }));
    const headers = createInit?.headers as Headers;
    expect(headers.get("x-csrf-token")).toBe("test-token");
    expect(JSON.parse(String(createInit?.body))).toMatchObject({
      sourceServerId: "server-a",
      targetServerId: "server-b",
      syncType: "BIDIRECTIONAL",
    });
  });

  // The box is off by default and the job is sent exactly as shown.
  it("creates a one-way mirror that keeps the target's extra files unless deletion is ticked", async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(jsonResponse({ jobs: [] }))
      .mockResolvedValueOnce(jsonResponse({ job: { id: "job-1" } }, 201))
      .mockResolvedValueOnce(jsonResponse({ jobs: [] }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);
    await screen.findByText("暂无同步任务");

    fireEvent.change(screen.getAllByRole("combobox")[0]!, { target: { value: "MIRROR" } });
    expect(screen.getByText("从 Source (10.0.0.1):/data/share 复制到 Target (10.0.0.2):/data/share")).toBeVisible();
    expect(screen.queryByText(/精确镜像/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "创建同步任务" }));
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(3));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const [, createInit] = vi.mocked(globalThis.fetch).mock.calls[1] ?? [];
    expect(JSON.parse(String(createInit?.body))).toMatchObject({ syncType: "MIRROR", deleteOrphans: false });
  });

  it("warns about a deleting mirror and creates it only after confirming the named target", async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(jsonResponse({ jobs: [] }))
      .mockResolvedValueOnce(jsonResponse({ job: { id: "job-1" } }, 201))
      .mockResolvedValueOnce(jsonResponse({ jobs: [] }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);
    await screen.findByText("暂无同步任务");

    fireEvent.change(screen.getAllByRole("combobox")[0]!, { target: { value: "MIRROR" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /删除目标端多余文件/ }));
    expect(screen.getByText(/^精确镜像/)).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("Target (10.0.0.2):/data/share");

    fireEvent.click(screen.getByRole("button", { name: "创建同步任务" }));
    expect(await screen.findByTestId("sync-delete-target")).toHaveTextContent("Target (10.0.0.2):/data/share");
    // Nothing is sent until the operator confirms.
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "创建并允许删除" }));
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(3));
    const [, createInit] = vi.mocked(globalThis.fetch).mock.calls[1] ?? [];
    expect(JSON.parse(String(createInit?.body))).toMatchObject({ syncType: "MIRROR", deleteOrphans: true });
  });

  it("previews the named target and requires fresh approval of a high-loss run", async () => {
    const job = {
      id: "job-9", name: "exact", syncType: "MIRROR", status: "IDLE", schedule: null, deleteOrphans: true,
      sourcePath: "/data/a", targetPath: "/data/b", lastSyncAt: null, lastSyncResult: null,
      sourceServer: servers[0], targetServer: servers[1],
    };
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(jsonResponse({ jobs: [job] }))
      .mockResolvedValueOnce(jsonResponse({ targetPath: "/data/b", revision: "a".repeat(64), highLoss: true, targetCount: 1000, deletions: 999, percent: 99.9 }))
      .mockResolvedValueOnce(jsonResponse({ success: true }, 202))
      .mockResolvedValueOnce(jsonResponse({ jobs: [job] }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

    fireEvent.click(await screen.findByRole("button", { name: "立即同步" }));
    expect(await screen.findByTestId("sync-delete-target")).toHaveTextContent("Target (10.0.0.2):/data/b");
    expect(screen.getByText(/999 项将被删除或替换（99.9%）/)).toBeVisible();
    expect(vi.mocked(globalThis.fetch).mock.calls[1]?.[0]).toBe("/api/sync-jobs/job-9/run?preview=1");
    fireEvent.click(screen.getByRole("button", { name: "复核大量删除" }));
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "批准此删除计划并运行" }));
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(4));
    const [url, options] = vi.mocked(globalThis.fetch).mock.calls[2]!;
    expect(url).toBe("/api/sync-jobs/job-9/run");
    expect(new Headers(options?.headers).get("x-mirror-revision")).toBe("a".repeat(64));
    expect(new Headers(options?.headers).get("x-mirror-high-loss")).toBe("1");
  });

  it("stops a running job after asking, and shows that the stop is under way (S3-P2-9)", async () => {
    const running = {
      id: "job-run", name: "nightly", syncType: "MIRROR", status: "RUNNING", schedule: null, deleteOrphans: false,
      sourcePath: "/data/a", targetPath: "/data/b", lastSyncAt: null, lastSyncResult: null, cancelRequestedAt: null,
      sourceServer: servers[0], targetServer: servers[1],
    };
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(jsonResponse({ jobs: [running] }))
      .mockResolvedValueOnce(jsonResponse({ success: true, cancelRequested: true }))
      .mockResolvedValue(jsonResponse({ jobs: [{ ...running, cancelRequestedAt: "2026-12-19T08:00:00.000Z" }] }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

    // A running job had a disabled "run now" and nothing else: it could only be waited out.
    expect(await screen.findByRole("button", { name: "停止同步" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "立即同步" })).not.toBeInTheDocument();
    // It is not edited while it runs.
    expect(await rowMenuItem(/^编辑/)).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "停止同步" }));
    expect(await screen.findByText("“nightly”正在运行。停止后已传输的文件会保留，下次同步从中断处继续。")).toBeVisible();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "停止同步" }));

    await waitFor(() => expect(vi.mocked(globalThis.fetch).mock.calls[1]?.[0]).toBe("/api/sync-jobs/job-run"));
    const request = vi.mocked(globalThis.fetch).mock.calls[1]![1] as RequestInit;
    expect(request.method).toBe("PATCH");
    expect(JSON.parse(String(request.body))).toEqual({ action: "cancel" });
    // The runner ends the transfer a few seconds later: until then the job says so.
    expect(await screen.findByText("已请求停止，正在结束本次传输…")).toBeVisible();
    expect(screen.getByRole("button", { name: "正在停止…" })).toBeDisabled();
  });

  it("says that a job was stopped by hand", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(jsonResponse({ jobs: [{
      id: "job-stopped", name: "nightly", syncType: "MIRROR", status: "IDLE", schedule: null, deleteOrphans: false,
      sourcePath: "/data/a", targetPath: "/data/b", lastSyncAt: null, lastSyncResult: "Cancelled",
      sourceServer: servers[0], targetServer: servers[1],
    }] }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);
    expect(await screen.findByText("已手动停止，已传输的文件保留在目标端")).toBeVisible();
    expect(screen.getByRole("button", { name: "立即同步" })).toBeEnabled();
  });

  it("edits a job's name, paths, schedule and compression, sending only what changed (S3-P2-9)", async () => {
    const job = {
      id: "job-edit", name: "mirror", syncType: "MIRROR", status: "IDLE", schedule: null, deleteOrphans: false, compress: false,
      sourcePath: "/data/a", targetPath: "/data/b", lastSyncAt: null, lastSyncResult: null,
      sourceServer: servers[0], targetServer: servers[1],
    };
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(jsonResponse({ jobs: [job] }))
      .mockResolvedValueOnce(jsonResponse({ success: true }))
      .mockResolvedValue(jsonResponse({ jobs: [{ ...job, name: "mirror v2" }] }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

    fireEvent.click(await rowMenuItem("编辑"));
    const dialog = await screen.findByRole("dialog", { name: "编辑同步任务" });
    fireEvent.change(within(dialog).getByLabelText("任务名称"), { target: { value: "mirror v2" } });
    fireEvent.change(within(dialog).getByLabelText("目标路径"), { target: { value: "/data/c" } });
    fireEvent.change(within(dialog).getByLabelText("调度频率"), { target: { value: "every:6h" } });
    fireEvent.click(within(dialog).getByLabelText("传输时压缩（rsync -z）"));
    // The servers of a job stay as they are.
    expect(within(dialog).getByText("源服务器和目标服务器不能修改；需要换服务器时请新建任务。")).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));

    await waitFor(() => expect(vi.mocked(globalThis.fetch).mock.calls[1]?.[0]).toBe("/api/sync-jobs/job-edit"));
    const request = vi.mocked(globalThis.fetch).mock.calls[1]![1] as RequestInit;
    expect(request.method).toBe("PATCH");
    // The source path was left alone and is not sent.
    expect(JSON.parse(String(request.body))).toEqual({ name: "mirror v2", targetPath: "/data/c", schedule: "every:6h", compress: true });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("confirms against the named target before an edit switches deletion on (S3-P2-9)", async () => {
    const job = {
      id: "job-del", name: "mirror", syncType: "MIRROR", status: "IDLE", schedule: null, deleteOrphans: false, compress: false,
      sourcePath: "/data/a", targetPath: "/data/b", lastSyncAt: null, lastSyncResult: null,
      sourceServer: servers[0], targetServer: servers[1],
    };
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(jsonResponse({ jobs: [job] }))
      .mockResolvedValueOnce(jsonResponse({ success: true }))
      .mockResolvedValue(jsonResponse({ jobs: [{ ...job, deleteOrphans: true }] }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

    fireEvent.click(await rowMenuItem("编辑"));
    const dialog = await screen.findByRole("dialog", { name: "编辑同步任务" });
    fireEvent.click(within(dialog).getByLabelText("删除目标端多余文件（仅镜像）"));
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    // Nothing is saved yet: the target that will lose files is named first.
    expect(await screen.findByTestId("sync-delete-target")).toHaveTextContent("Target (10.0.0.2):/data/b");
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "保存并允许删除" }));
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(3));
    expect(JSON.parse(String((vi.mocked(globalThis.fetch).mock.calls[1]![1] as RequestInit).body))).toEqual({ deleteOrphans: true });
  });

  it("shows why a run failed instead of only its counters", async () => {
    const job = {
      id: "job-1",
      name: "两地同步",
      syncType: "BIDIRECTIONAL",
      status: "ERROR",
      schedule: null,
      deleteOrphans: false,
      lastSyncAt: "2026-08-27T00:00:00.000Z",
      lastSyncResult: "Partial: forward completed (3 files, 1 MB, 4s); reverse failed: disk full. Bidirectional sync is not transactional.",
      sourceServer: { id: "server-a", name: "Source", host: "10.0.0.1" },
      targetServer: { id: "server-b", name: "Target", host: "10.0.0.2" },
    };
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(jsonResponse({ jobs: [job] }))
      .mockResolvedValueOnce(jsonResponse({ report: { conflictHints: ["较新者胜出"], history: [] } }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

    fireEvent.click(await rowMenuItem("报告"));

    expect(await screen.findByText("较新者胜出")).toBeVisible();
    expect(screen.getByText("反向同步失败。正向已传输的 3 个文件会保留。")).toBeVisible();
    fireEvent.click(screen.getByText("技术详情"));
    expect(screen.getByText("disk full")).toBeVisible();
  });

  it("uses the shared notice for API errors", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(jsonResponse({ error: "同步服务不可用" }, 503));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("同步服务不可用");
  });
});

describe("BidirectionalSyncPanel preview", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    document.cookie = "csrf_token=test-token";
  });

  it("[P3-7] shows what a run would copy and delete, from the row's menu", async () => {
    const job = {
      id: "job-p", name: "photos", syncType: "MIRROR", status: "IDLE", schedule: null, deleteOrphans: true,
      sourcePath: "/srv/photos", targetPath: "/backup/photos", lastSyncAt: null, lastSyncResult: null, cancelRequestedAt: null,
      sourceServer: servers[0], targetServer: servers[1],
    };
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(jsonResponse({ jobs: [job] }))
      .mockResolvedValueOnce(jsonResponse({ revision: "r", targetCount: 4, deletions: 1, percent: 25, highLoss: false, targetPath: "/backup/photos",
        changes: { copyCount: 3, bytes: 3000, copies: ["latest", "photos/a.jpg", "photos/b.jpg"], deleteCount: 1, deletions: ["old.log"] } }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);

    fireEvent.click(await rowMenuItem("预览"));
    const dialog = await screen.findByRole("dialog", { name: "预览：photos" });
    expect(vi.mocked(globalThis.fetch).mock.calls[1]?.[0]).toBe("/api/sync-jobs/job-p/run?preview=1&rehearse=1");
    expect(within(dialog).getByText(/运行会复制 3 个文件/)).toBeVisible();
    expect(within(dialog).getByText("运行会删除目标中的 1 项。")).toBeVisible();
    expect(within(dialog).getByText("photos/a.jpg")).toBeVisible();
    expect(within(dialog).getByText("old.log")).toBeVisible();
    expect(within(dialog).getByText(/没有写入任何内容/)).toBeVisible();
  });

  it("[P3-7] says in the menu why a two-way job has no preview", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(jsonResponse({ jobs: [{
      id: "job-2", name: "both", syncType: "BIDIRECTIONAL", status: "IDLE", schedule: null, deleteOrphans: false,
      sourcePath: "/a", targetPath: "/b", lastSyncAt: null, lastSyncResult: null, cancelRequestedAt: null,
      sourceServer: servers[0], targetServer: servers[1],
    }] }));
    renderWithI18n(<BidirectionalSyncPanel canManage servers={servers} />);
    const item = await rowMenuItem(/^预览/);
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveTextContent("双向同步无法预览");
  });
});
