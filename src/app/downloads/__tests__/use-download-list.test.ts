import { act, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "@/lib/http/api-client";
import { renderHookWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { useDownloadList } from "../use-download-list";
import { useDownloadActions } from "../use-download-mutations";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }));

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

it("polls the head and active pages only, then rebuilds history when the head cursor changes", async () => {
  const head = { tasks: [first], nextCursor: first.id };
  const history = { tasks: [second], nextCursor: second.id };
  const running = { tasks: [{ ...third, status: "RUNNING" }] };
  const get = vi.mocked(api.get)
    .mockResolvedValueOnce(head).mockResolvedValueOnce(history).mockResolvedValueOnce(running)
    .mockResolvedValueOnce(head).mockResolvedValueOnce({ tasks: [third] })
    .mockResolvedValueOnce(head)
    .mockResolvedValueOnce({ tasks: [second], nextCursor: second.id }).mockResolvedValueOnce({ tasks: [third] });
  const result = await renderList();
  await act(async () => result.current.list.loadMore());
  await act(async () => result.current.list.loadMore());
  const poll = () => act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await poll();
  expect(result.current.list.tasks).toEqual([first, second, third]);
  expect(get.mock.calls.slice(3).map(([url]) => url)).toEqual(["/api/downloads", "/api/downloads?cursor=second"]);
  await poll();
  expect(get).toHaveBeenCalledTimes(6);
  expect(result.current.list.tasks).toEqual([first, second, third]);
  await poll();
  expect(get).toHaveBeenCalledTimes(8);
  expect(result.current.list.tasks).toEqual([second, third]);
});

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

const failedTask = { id: "old", status: "FAILED", category: "video", url: "https://example.com/file", server: {} };

it("follows a single retry from a task link, clearing filters that would hide the new task", async () => {
  window.history.replaceState({}, "", "/downloads?taskId=old&status=FAILED&category=video#history");
  const pending = { id: "new+&id", status: "PENDING" };
  vi.mocked(api.get).mockResolvedValueOnce({ tasks: [failedTask] }).mockResolvedValueOnce({ tasks: [pending] });
  vi.mocked(api.post).mockResolvedValueOnce({ count: 1, taskId: pending.id });
  const result = await renderList();
  await act(async () => {
    result.current.actions.onRowAction(failedTask.id, "retry");
    result.current.actions.onRowAction(failedTask.id, "retry");
  });
  await waitFor(() => expect(result.current.list.filteredTasks).toEqual([pending]));
  expect(api.post).toHaveBeenCalledOnce();
  expect(window.location.search).toBe("?taskId=new%2B%26id");
  expect(window.location.hash).toBe("#history");
  expect(vi.mocked(api.get).mock.calls.at(-1)?.[0]).toBe("/api/downloads?taskId=new%2B%26id");
});

it("does not jump to a retry after the reader switches to a different filter", async () => {
  window.history.replaceState({}, "", "/downloads?taskId=old");
  const submission = Promise.withResolvers<unknown>();
  vi.mocked(api.get).mockResolvedValueOnce({ tasks: [failedTask] }).mockResolvedValue({ tasks: [first] });
  vi.mocked(api.post).mockReturnValueOnce(submission.promise);
  const result = await renderList();
  act(() => result.current.actions.onRowAction(failedTask.id, "retry"));
  act(() => result.current.list.filters.setFilter("COMPLETED"));
  await waitFor(() => expect(result.current.list.filteredTasks).toEqual([first]));
  await act(async () => submission.resolve({ count: 1, taskId: "new" }));
  expect(window.location.search).toBe("?status=COMPLETED");
  expect(result.current.list.filteredTasks).toEqual([first]);
});

it("returns to the list after purging the focused task", async () => {
  window.history.replaceState({}, "", "/downloads?taskId=first");
  vi.mocked(api.get).mockResolvedValueOnce({ tasks: [first] }).mockResolvedValueOnce({ tasks: [second] });
  const result = await renderList();
  await act(async () => result.current.actions.onRowAction(first.id, "purge"));
  await waitFor(() => expect(result.current.list.filteredTasks).toEqual([second]));
  expect(window.location.search).toBe("");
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
