import { act, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "@/lib/http/api-client";
import { renderHookWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { useDownloadList } from "../use-download-list";
import { useDownloadActions } from "../use-download-mutations";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), delete: vi.fn() } }));

const first = { id: "first", status: "COMPLETED" };
const second = { id: "second", status: "COMPLETED" };
const third = { id: "third", status: "COMPLETED" };

beforeEach(() => {
  window.history.replaceState({}, "", "/downloads");
  vi.resetAllMocks();
  vi.mocked(api.delete).mockResolvedValue({ success: true });
});

async function renderList() {
  const { result } = renderHookWithI18n(() => {
    const list = useDownloadList();
    return { list, actions: useDownloadActions(list) };
  });
  await waitFor(() => expect(result.current.list.loading).toBe(false));
  return result;
}

it("locates an older task by id and leaves the focused view when changing filters", async () => {
  window.history.replaceState({}, "", "/downloads?taskId=old%26task");
  const get = vi.mocked(api.get)
    .mockResolvedValueOnce({ tasks: [] })
    .mockResolvedValueOnce({ tasks: [first] });
  const result = await renderList();
  expect(get.mock.calls[0]?.[0]).toBe("/api/downloads?taskId=old%26task");
  act(() => result.current.list.filters.setFilter("COMPLETED"));
  await waitFor(() => expect(result.current.list.filteredTasks).toEqual([first]));
  expect(window.location.search).toBe("?status=COMPLETED");
  expect(get.mock.calls[1]?.[0]).toBe("/api/downloads?status=COMPLETED");
});

it("keeps a purged task out when an older poll answers and its replacement fails", async () => {
  const stale = Promise.withResolvers<unknown>();
  vi.mocked(api.get)
    .mockResolvedValueOnce({ tasks: [first, second] })
    .mockReturnValueOnce(stale.promise)
    .mockRejectedValueOnce(new Error("刷新失败"));

  const result = await renderList();
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await act(async () => { result.current.actions.onRowAction(first.id, "purge"); });
  expect(vi.mocked(api.get).mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  expect(result.current.list.tasks).toEqual([second]);

  await act(async () => { stale.resolve({ tasks: [first, second] }); });
  expect(result.current.list.loadFailed).toBe("刷新失败");
  expect(result.current.list.tasks).toEqual([second]);
  expect(api.get).toHaveBeenCalledTimes(3);
});

it.each([false, true])("rebuilds a page from a fresh cursor after purging the old one (needs retry: %s)", async (retry) => {
  const stale = Promise.withResolvers<unknown>();
  const get = vi.mocked(api.get)
    .mockResolvedValueOnce({ tasks: [first], nextCursor: first.id })
    .mockReturnValueOnce(stale.promise);
  if (retry) get.mockRejectedValueOnce(new Error("刷新失败"));
  get.mockResolvedValueOnce({ tasks: [second], nextCursor: second.id })
    .mockResolvedValueOnce({ tasks: [third] });

  const result = await renderList();
  act(() => { void result.current.list.loadMore(); });
  await act(async () => { result.current.actions.onRowAction(first.id, "purge"); });
  await act(async () => { stale.resolve({ tasks: [second] }); });
  if (retry) {
    expect(result.current.list.loadFailed).toBe("刷新失败");
    await act(async () => { void result.current.list.retry(); });
  }

  expect(get.mock.calls.map(([url]) => url)).toEqual([
    "/api/downloads", "/api/downloads?cursor=first", ...(retry ? ["/api/downloads"] : []),
    "/api/downloads", "/api/downloads?cursor=second",
  ]);
  expect(result.current.list.tasks).toEqual([second, third]);
  expect(result.current.list.loadingMore).toBe(false);
});

it("drops a pending page when the filter changes even if its transport ignores cancellation", async () => {
  const stale = Promise.withResolvers<unknown>();
  const failed = { id: "failed", status: "FAILED" };
  vi.mocked(api.get)
    .mockResolvedValueOnce({ tasks: [first], nextCursor: first.id })
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce({ tasks: [failed] });

  const result = await renderList();
  act(() => { void result.current.list.loadMore(); });
  await act(async () => { result.current.list.filters.setFilter("FAILED"); });
  expect(result.current.list.tasks).toEqual([failed]);
  expect(result.current.list.loadingMore).toBe(false);
  await act(async () => { stale.reject(new Error("旧页面加载失败")); });
  expect(result.current.list.loadFailed).toBe("");
  expect(result.current.list.tasks).toEqual([failed]);
});
