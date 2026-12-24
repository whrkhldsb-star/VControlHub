import { act } from "@testing-library/react";
import { renderHookWithI18n as renderHook } from "@/lib/i18n/__tests__/test-helpers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useQuickServiceActions } from "../use-quick-service-actions";
import { readJobStates } from "../job-states";
import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";

vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

// Results are toasts: they show where the click was, however far down the page that is.
const addToast = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/components/toast-provider", () => ({
  useToast: () => ({ addToast }),
  ToastProvider: ({ children }: { children: React.ReactNode }) => children,
}));
/** The latest result, in the terms the hook's callers use. */
function lastMessage(): { type: "ok" | "err"; text: string; options?: { duration?: number; action?: { label: string; href: string } } } | null {
  const call = addToast.mock.calls.at(-1);
  return call ? { type: call[0] === "success" ? "ok" : "err", text: call[1], options: call[2] } : null;
}

const okResp = (extra: Record<string, unknown> = {}) =>
  ({ success: true, queued: true, taskId: "job:test", ...extra });

const fetchCatalog = vi.fn(async () => {});
const fetchSources = vi.fn(async () => {});

describe("useQuickServiceActions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(api.post).mockReset();
    vi.mocked(api.patch).mockReset();
    vi.mocked(api.delete).mockReset();
    addToast.mockReset();
    refresh.mockReset();
    fetchCatalog.mockReset();
    fetchSources.mockReset();
    fetchCatalog.mockResolvedValue(undefined);
    fetchSources.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("exposes a stable API shape", () => {
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    expect(lastMessage()).toBeNull();
    expect(result.current.isBusy("alist")).toBe(false);
    expect(result.current.syncing).toBeNull();
    expect(typeof result.current.showMessage).toBe("function");
    expect(typeof result.current.doInstall).toBe("function");
    expect(typeof result.current.doAction).toBe("function");
    expect(typeof result.current.doUninstall).toBe("function");
    expect(typeof result.current.doSync).toBe("function");
    expect(typeof result.current.doToggleSource).toBe("function");
    expect(typeof result.current.doDeleteSource).toBe("function");
    expect(typeof result.current.doAddSource).toBe("function");
  });

  it("says the result in a toast: a failure stays longer, a queued task links to the task centre", async () => {
    // It was a notice at the top of the page that went away after four seconds: after "stop", "update" or
    // "uninstall" on a card further down, nothing changed where the click was — least of all the reason of a failure.
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    act(() => {
      result.current.showMessage({ type: "ok", text: "hello" });
    });
    expect(addToast).toHaveBeenLastCalledWith("success", "hello", { duration: undefined, action: undefined });
    act(() => {
      result.current.showMessage({ type: "err", text: "镜像拉取失败", taskId: "job:1" });
    });
    expect(addToast).toHaveBeenLastCalledWith("error", "镜像拉取失败", { duration: 10_000, action: { label: "查看任务中心", href: "/operation-tasks?task=job%3A1" } });
  });

  it("a service is busy while its installation is being asked for, and until the queued job ends", async () => {
    vi.mocked(api.post).mockResolvedValue(okResp({ taskId: "job:ins_1" }));
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    const preview = {
      action: "install" as const,
      item: { slug: "alist", name: "AList", defaultPort: 5244, port: null },
      port: 5244,
    };
    let promise!: ReturnType<typeof result.current.doInstall>;
    act(() => {
      promise = result.current.doInstall(preview);
    });
    expect(result.current.isBusy("alist")).toBe(true);
    await act(async () => {
      expect(await promise).toBe(true);
    });
    expect(result.current.pendingJobs).toHaveLength(1);
    expect(result.current.isBusy("alist")).toBe(true);
    // Queued, not done: neutral, not a green success.
    expect(addToast.mock.calls.at(-1)?.[0]).toBe("info");
    expect(lastMessage()?.text).toMatch(/安装已排队/);
    expect(lastMessage()?.options?.action?.href).toBe("/operation-tasks?task=job%3Ains_1");
    expect(api.post).toHaveBeenCalledWith("/api/quick-services", { slug: "alist", customPort: 5244, serverId: null });
  });

  it("submits the reviewed revision once and distinguishes a review conflict from a port conflict", async () => {
    const { result } = renderHook(() => useQuickServiceActions({ fetchCatalog, fetchSources, selectedServerId: "node-a" }));
    const preview = { action: "install" as const, item: { slug: "demo", name: "Demo", defaultPort: 80, port: null, revision: "original" }, port: 8080 };
    vi.mocked(api.post).mockRejectedValueOnce(new ApiError(409, { reviewChanged: true }));
    await act(async () => { expect(await result.current.doInstall(preview)).toBe("reviewChanged"); });
    expect(vi.mocked(api.post).mock.calls[0]![1]).toEqual({ slug: "demo", revision: "original", customPort: 8080, serverId: "node-a" });
    expect(api.post).toHaveBeenCalledOnce();
    vi.mocked(api.post).mockRejectedValueOnce(new ApiError(409, { portConflict: true }));
    await act(async () => { expect(await result.current.doInstall(preview)).toBe(false); });
  });

  it.each(["denial", 401, 403, 409])("stops after one permanent status refusal (%s) without resubmitting", async kind => {
    const reader = vi.fn();
    if (typeof kind === "string") reader.mockResolvedValue({ accessDenied: true, status: 403 });
    else reader.mockRejectedValue(new ApiError(kind, {}));
    vi.mocked(api.patch).mockResolvedValue(okResp());
    const { result } = renderHook(() => useQuickServiceActions({ fetchCatalog, fetchSources, fetchJobStates: reader }));
    await act(async () => { await result.current.doAction("demo", "start"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(16 * 60_000); });
    expect(reader).toHaveBeenCalledOnce();
    expect(api.patch).toHaveBeenCalledOnce();
    expect(result.current.pendingJobs).toEqual([]);
    expect(lastMessage()?.text).toContain("已停止跟踪");
    expect(addToast).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledTimes(kind === 409 ? 1 : 0);
  });

  it("clears tracking and refreshes the session and catalog once on customer conflict", async () => {
    vi.mocked(api.post).mockRejectedValue(new ApiError(409, { code: "CONFLICT" }));
    vi.mocked(api.patch).mockResolvedValue(okResp());
    const { result } = renderHook(() => useQuickServiceActions({ fetchCatalog, fetchSources, fetchJobStates: readJobStates }));
    await act(async () => { await result.current.doAction("demo", "start"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(api.post).toHaveBeenCalledOnce();
    expect(result.current.pendingJobs).toEqual([]);
    expect(result.current.isBusy("demo")).toBe(false);
    expect(refresh).toHaveBeenCalledOnce();
    expect(fetchCatalog).toHaveBeenCalledOnce();
  });

  it("backs off a transient status failure and recovers without resubmitting", async () => {
    const reader = vi.fn().mockRejectedValueOnce(new ApiError(503, {})).mockResolvedValue([{ id: "test", status: "completed" }]);
    vi.mocked(api.patch).mockResolvedValue(okResp());
    const { result } = renderHook(() => useQuickServiceActions({ fetchCatalog, fetchSources, fetchJobStates: reader }));
    await act(async () => { await result.current.doAction("demo", "start"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(7_499); });
    expect(reader).toHaveBeenCalledOnce();
    expect(result.current.isBusy("demo")).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(reader).toHaveBeenCalledTimes(2);
    expect(result.current.isBusy("demo")).toBe(false);
    expect(lastMessage()?.type).toBe("ok");
    expect(api.patch).toHaveBeenCalledOnce();
  });

  it("doInstall surfaces an error message on failure", async () => {
    vi.mocked(api.post).mockRejectedValue(new Error("镜像拉取失败"));
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    await act(async () => {
      await result.current.doInstall({
        action: "install",
        item: { slug: "alist", name: "AList", defaultPort: 5244, port: null },
        port: 5244,
      });
    });
    expect(result.current.isBusy("alist")).toBe(false);
    expect(lastMessage()?.type).toBe("err");
    expect(lastMessage()?.text).toBe("镜像拉取失败");
  });

  it("doAction 'start' queued produces a queued message and polls catalog until the worker settles", async () => {
    vi.mocked(api.patch).mockResolvedValue(okResp({ taskId: "job:start_1" }));
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    await act(async () => {
      await result.current.doAction("alist", "start");
    });
    expect(lastMessage()?.text).toMatch(/启动已排队/);
    expect(fetchCatalog).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_100);
    });
    expect(fetchCatalog).toHaveBeenCalledTimes(3);
  });

  it("doAction 'update' non-queued includes health and log details", async () => {
    vi.mocked(api.patch).mockResolvedValue({
      success: true,
      queued: false,
      health: "healthy",
      logTail: "line1\nline2\nline3",
    });
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    await act(async () => {
      await result.current.doAction("alist", "update");
    });
    expect(lastMessage()?.text).toMatch(/更新完成/);
    expect(lastMessage()?.text).toMatch(/健康状态：healthy/);
    expect(lastMessage()?.text).toMatch(/最近日志：line2 \/ line3/);
  });

  it("doUninstall with deleteVolumes true surfaces the right queued text", async () => {
    vi.mocked(api.delete).mockResolvedValue(okResp({ taskId: "job:un_1" }));
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    await act(async () => {
      await result.current.doUninstall({ slug: "alist", deleteVolumes: true });
    });
    expect(api.delete).toHaveBeenCalledWith("/api/quick-services/alist", {
      body: JSON.stringify({ deleteVolumes: true, serverId: null }),
    });
    expect(lastMessage()?.text).toMatch(/卸载并删除数据目录已排队/);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_100);
    });
    expect(fetchCatalog).toHaveBeenCalledTimes(3);
  });

  it("doUninstall non-queued keeps the data directory", async () => {
    vi.mocked(api.delete).mockResolvedValue({ success: true, queued: false });
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    await act(async () => {
      await result.current.doUninstall({ slug: "alist", deleteVolumes: false });
    });
    expect(lastMessage()?.text).toBe("已卸载，数据目录已保留");
  });

  it.each([
    [{ result: { synced: 0, errors: 1 } }, "同步失败"],
    [{ results: [{ synced: 2, errors: 0 }, { synced: 0, errors: 1 }] }, "部分同步失败"],
  ] as const)("reports errors in a successful HTTP response %o", async (receipt, message) => {
    vi.mocked(api.patch).mockResolvedValue(receipt);
    const { result } = renderHook(() => useQuickServiceActions({ fetchCatalog, fetchSources }));
    await act(async () => result.current.doSync("result" in receipt ? "src_1" : undefined));
    expect(lastMessage()).toMatchObject({ type: "err", text: expect.stringContaining(message) });
    expect(fetchSources).toHaveBeenCalledTimes(1);
  });

  it("doSync flips syncing state and refreshes both sources and catalog", async () => {
    vi.mocked(api.patch).mockResolvedValue({ result: { synced: 2, errors: 0 } });
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    let promise!: Promise<void>;
    act(() => {
      promise = result.current.doSync("src_1");
    });
    expect(result.current.syncing).toBe("src_1");
    await act(async () => {
      await promise;
    });
    expect(result.current.syncing).toBeNull();
    expect(fetchSources).toHaveBeenCalledTimes(1);
    expect(fetchCatalog).toHaveBeenCalledTimes(1);
    expect(lastMessage()?.text).toMatch(/同步完成/);
  });

  it("doToggleSource refreshes the catalog when disabling and when enabling", async () => {
    vi.mocked(api.patch).mockResolvedValue({ success: true });
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    await act(async () => {
      await result.current.doToggleSource("src_1", false);
    });
    expect(api.patch).toHaveBeenLastCalledWith("/api/app-sources", { action: "toggle", sourceId: "src_1", enabled: false });
    expect(fetchSources).toHaveBeenCalledTimes(1);
    expect(fetchCatalog).toHaveBeenCalledTimes(1);

    vi.mocked(api.patch).mockResolvedValue({ success: true });
    fetchSources.mockClear();
    fetchCatalog.mockClear();
    await act(async () => {
      await result.current.doToggleSource("src_1", true);
    });
    expect(api.patch).toHaveBeenLastCalledWith("/api/app-sources", { action: "toggle", sourceId: "src_1", enabled: true });
    expect(fetchSources).toHaveBeenCalledTimes(1);
    // A re-enabled source's apps come back into the catalog.
    expect(fetchCatalog).toHaveBeenCalledTimes(1);
  });

  it("doToggleSource on error says why", async () => {
    vi.mocked(api.patch).mockRejectedValue(new Error("应用源不存在"));
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    await act(async () => {
      await result.current.doToggleSource("src_1", true);
    });
    expect(lastMessage()?.type).toBe("err");
    expect(lastMessage()?.text).toBe("应用源不存在");

    vi.mocked(api.patch).mockRejectedValue({ status: 500 });
    await act(async () => {
      await result.current.doToggleSource("src_1", true);
    });
    expect(lastMessage()?.text).toBe("操作失败");
  });

  it("puts a slug and a source id into the address as one segment", async () => {
    // Slugs come from third-party catalogs: "a/b?x" asked another route.
    vi.mocked(api.patch).mockResolvedValue({ success: true });
    vi.mocked(api.delete).mockResolvedValue({ success: true });
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    await act(async () => {
      await result.current.doAction("feed-a/b?x", "stop");
      await result.current.doUninstall({ slug: "feed-a/b?x", deleteVolumes: false });
      await result.current.doDeleteSource("src 1&x");
    });
    expect(api.patch).toHaveBeenCalledWith("/api/quick-services/feed-a%2Fb%3Fx", expect.any(Object));
    expect(vi.mocked(api.delete).mock.calls.map(([address]) => address)).toEqual([
      "/api/quick-services/feed-a%2Fb%3Fx",
      "/api/app-sources?sourceId=src%201%26x",
    ]);
  });

  it("doDeleteSource refreshes both sources and catalog on success", async () => {
    vi.mocked(api.delete).mockResolvedValue({ success: true });
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    await act(async () => {
      await result.current.doDeleteSource("src_1");
    });
    expect(api.delete).toHaveBeenCalledWith("/api/app-sources?sourceId=src_1");
    expect(fetchSources).toHaveBeenCalledTimes(1);
    expect(fetchCatalog).toHaveBeenCalledTimes(1);
    expect(lastMessage()?.text).toBe("源已删除");
  });

  it("keeps a service busy while an action on another one ends, and asks for each action once", async () => {
    const answers: Array<() => void> = [];
    vi.mocked(api.patch).mockImplementation(() => new Promise((resolve) => { answers.push(() => resolve({ success: true, status: "running" })); }) as never);
    const { result } = renderHook(() => useQuickServiceActions({ fetchCatalog, fetchSources }));
    let first!: Promise<void>, second!: Promise<void>;
    act(() => { first = result.current.doAction("one", "stop"); second = result.current.doAction("two", "start"); });
    await act(async () => { answers[0]!(); await first; });
    expect(result.current.isBusy("one")).toBe(false);
    expect(result.current.isBusy("two")).toBe(true);
    await act(async () => { await result.current.doAction("two", "start"); });
    expect(api.patch).toHaveBeenCalledTimes(2);
    await act(async () => { answers[1]!(); await second; });
    expect(result.current.isBusy("two")).toBe(false);
  });

  it("doAddSource rejects an empty form and skips the network call", async () => {
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    await act(async () => {
      await result.current.doAddSource({
        name: "",
        displayName: "Foo",
        url: "https://x",
        type: "json",
      });
    });
    expect(api.post).not.toHaveBeenCalled();
    expect(lastMessage()?.text).toMatch(/请先填写完整的源信息/);
  });

  it("doAddSource happy path trims and posts", async () => {
    vi.mocked(api.post).mockResolvedValue({ success: true });
    const { result } = renderHook(() =>
      useQuickServiceActions({ fetchCatalog, fetchSources }),
    );
    await act(async () => {
      await result.current.doAddSource({
        name: "  linuxserver  ",
        displayName: "  LinuxServer.io  ",
        url: "  https://example.com/apps.json  ",
        type: "linuxserver",
      });
    });
    expect(api.post).toHaveBeenCalledWith("/api/app-sources", {
      name: "linuxserver",
      displayName: "LinuxServer.io",
      url: "https://example.com/apps.json",
      type: "linuxserver",
    });
    expect(lastMessage()?.text).toBe("应用源已添加");
  });
});
