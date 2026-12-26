import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Tests for `useImageBedActions`. The destructive paths get the attention: batch delete must refuse an empty
 * selection and must not fire twice, and a failed single delete keeps what it was asked for so the dialog can say
 * why and be tried again.
 */
const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn(), addToast: vi.fn() }));

vi.mock("@/lib/http/api-client", () => ({ api: { get: mocks.get, post: mocks.post, delete: mocks.delete } }));
vi.mock("@/components/toast-provider", () => ({ useToast: () => ({ addToast: mocks.addToast }) }));

import { useImageBedActions } from "../use-image-bed-actions";

function setup(overrides: Record<string, unknown> = {}) {
  const state = { fetched: [] as number[] };
  const args = {
    t: (key: string) => key,
    search: "",
    page: 1,
    showAll: false,
    images: [
      { id: "img_1", filename: "cover.jpg", publicUrl: "/i/1", album: "photos" },
      { id: "img_2", filename: "banner.png", publicUrl: "/i/2", album: "photos" },
    ] as never,
    fetchImages: (p = 1) => { state.fetched.push(p); },
    ...overrides,
  };
  return { state, args };
}

describe("useImageBedActions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.get.mockResolvedValue({});
    mocks.post.mockResolvedValue({});
    mocks.delete.mockResolvedValue({});
  });

  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe("copy and feedback", () => {
    it("surfaces feedback through the global toast provider", () => {
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.showToast("first"); });
      expect(mocks.addToast).toHaveBeenCalledWith("success", "first");
      act(() => { result.current.showToast("second", "alert"); });
      expect(mocks.addToast).toHaveBeenLastCalledWith("error", "second");
    });

    it("reports unavailable clipboard support without throwing", async () => {
      vi.stubGlobal("navigator", { clipboard: undefined });
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      await act(async () => { await result.current.copyLink("/i/1"); });
      expect(mocks.addToast).toHaveBeenCalledWith("error", "imageBed.toast.copyFailed");
    });

    it("escapes copied HTML so filenames cannot create attributes or elements", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      const filename = '\" onload=\"alert(1)\"><script>bad</script>&.png';
      await act(async () => { await result.current.copyHTML({ filename, publicUrl: "/i/1" } as never); });
      const markup = document.createElement("div");
      expect(writeText).toHaveBeenCalledTimes(1);
      markup.innerHTML = writeText.mock.calls[0]![0];
      expect(markup.children).toHaveLength(1);
      expect(markup.firstElementChild?.tagName).toBe("IMG");
      expect(markup.firstElementChild?.getAttributeNames().sort()).toEqual(["alt", "src"]);
      expect(markup.firstElementChild?.getAttribute("alt")).toBe(filename);
    });

    it("escapes brackets and line breaks in copied Markdown labels", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      await act(async () => { await result.current.copyMarkdown({ filename: "[cover]\\test\n.png", publicUrl: "/i/1" } as never); });
      expect(writeText).toHaveBeenCalledWith(`![\\[cover\\]\\\\test .png](${window.location.origin}/i/1)`);
    });
  });

  describe("what a failure says", () => {
    it("says why a batch action or the statistics failed", async () => {
      // "批量操作出错" / "获取统计信息失败" alone, whatever the server answered.
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));

      mocks.post.mockRejectedValueOnce(new Error("请求过于频繁"));
      act(() => { result.current.toggleSelect("img_1"); });
      await act(async () => { await result.current.runBatchAction("setPrivate"); });
      expect(mocks.addToast).toHaveBeenLastCalledWith("error", "imageBed.toast.batchError: 请求过于频繁");

      mocks.get.mockRejectedValueOnce(new Error("缺少权限: image:read"));
      await act(async () => { await result.current.fetchStats(); });
      expect(mocks.addToast).toHaveBeenLastCalledWith("error", "imageBed.toast.fetchStatsFailed: 缺少权限: image:read");
    });
  });

  describe("destructive paths", () => {
    it("refuses a batch delete with nothing selected", async () => {
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.requestBatchDelete(); });
      expect(result.current.pendingDelete).toBeNull();
    });

    it("stages a single delete without calling the API until confirmed", () => {
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.requestDelete(args.images[0] as never); });
      expect(result.current.pendingDelete).toMatchObject({ type: "single", id: "img_1" });
      expect(mocks.delete).not.toHaveBeenCalled();
    });

    it("deletes the staged image and refreshes the current page", async () => {
      const { state, args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.requestDelete(args.images[0] as never); });
      await act(async () => { await result.current.confirmDelete(); });
      expect(mocks.delete).toHaveBeenCalledWith("/api/images/img_1");
      expect(result.current.pendingDelete).toBeNull();
      expect(state.fetched).toContain(1);
    });

    it("hands a refused delete to the dialog that asked, and keeps the image staged", async () => {
      mocks.delete.mockRejectedValue(new Error("只能删除自己上传的图片"));
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.requestDelete(args.images[0] as never); });
      await act(async () => { await expect(result.current.confirmDelete()).rejects.toThrow("只能删除自己上传的图片"); });
      expect(result.current.pendingDelete).toMatchObject({ type: "single", id: "img_1" });
      expect(mocks.addToast).not.toHaveBeenCalled();
    });

    it("sends the selected ids for a batch delete", async () => {
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.toggleSelect("img_1"); });
      act(() => { result.current.toggleSelect("img_2"); });
      act(() => { result.current.requestBatchDelete(); });
      await act(async () => { await result.current.confirmDelete(); });
      const call = mocks.post.mock.calls.find((c) => c[0] === "/api/images/batch");
      expect(call![1]).toEqual({ action: "delete", ids: ["img_1", "img_2"] });
      expect(result.current.pendingDelete).toBeNull();
    });

    it("requires a new confirmation when a refresh removes a selected image", async () => {
      const { args } = setup();
      const image = (id: string) => ({
        id, filename: id + ".png", publicUrl: "/i/" + id, album: null, mimeType: "image/png",
        isPublic: false, createdAt: "2026-01-01T00:00:00Z", sizeBytes: 32,
      });
      const { result, rerender } = renderHook(
        (ids: string[]) => useImageBedActions({ ...args, images: ids.map(image) }),
        { initialProps: ["old", "kept"] },
      );
      act(() => result.current.selectAll());
      act(() => result.current.requestBatchDelete());
      expect(result.current.pendingDelete?.type).toBe("batch");
      rerender(["kept", "old"]);
      expect(result.current.pendingDelete?.type).toBe("batch");
      rerender(["new", "kept"]);
      expect(result.current.pendingDelete).toBeNull();
      await act(async () => result.current.confirmDelete());
      expect(mocks.post).not.toHaveBeenCalled();
      rerender(["old", "kept"]);
      expect([...result.current.selectedIds]).toEqual(["kept"]);
      act(() => result.current.requestBatchDelete());
      await act(async () => result.current.confirmDelete());
      expect(mocks.post).toHaveBeenCalledExactlyOnceWith("/api/images/batch", { action: "delete", ids: ["kept"] });
    });

    it("retains the batch confirmation and selection after a failed request so it can be retried", async () => {
      mocks.post.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue({ deleted: 1 });
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.toggleSelect("img_1"); });
      act(() => { result.current.requestBatchDelete(); });
      await act(async () => { await result.current.confirmDelete(); });
      expect(result.current.pendingDelete).toEqual({ type: "batch", ids: new Set(["img_1"]) });
      expect(result.current.selectedIds.has("img_1")).toBe(true);
      expect(mocks.addToast).toHaveBeenCalledWith("error", "imageBed.toast.batchError: unavailable");
      await act(async () => { await result.current.confirmDelete(); });
      expect(result.current.pendingDelete).toBeNull();
      expect(result.current.selectedIds.size).toBe(0);
    });

    it("keeps the images a batch delete could not remove selected, and says so", async () => {
      // 207: one of two deleted. The page said "succeeded", left batch
      // mode and cleared the selection, so the failed one had to be found again.
      mocks.post.mockResolvedValueOnce({ success: false, partial: true, deleted: 1, failedFileIds: ["img_2"] });
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.toggleBatchMode(); });
      act(() => { result.current.toggleSelect("img_1"); });
      act(() => { result.current.toggleSelect("img_2"); });
      act(() => { result.current.requestBatchDelete(); });
      await act(async () => { await result.current.confirmDelete(); });
      expect(mocks.addToast).toHaveBeenCalledWith("error", "imageBed.toast.batchPartial");
      expect([...result.current.selectedIds]).toEqual(["img_2"]);
      expect(result.current.batchMode).toBe(true);
    });

    it("warns when a deleted image left files behind", async () => {
      mocks.delete.mockResolvedValueOnce({ success: false, deleted: true, cleanupPending: true, cleanupFailures: ["imageBed"] });
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.requestDelete(args.images[0] as never); });
      await act(async () => { await result.current.confirmDelete(); });
      expect(mocks.addToast).toHaveBeenCalledWith("error", "imageBed.toast.deletedCleanupPending");
      expect(result.current.pendingDelete).toBeNull();
    });

    it("warns when a batch of deleted images left a storage copy behind", async () => {
      // 207 with nothing failed: the images are gone, a copy in a storage folder is not.
      mocks.post.mockResolvedValueOnce({ deleted: 2, filesDeleted: 2, failedFileIds: [], linkedCleanupFailures: ["img_1"], cleanupPending: true });
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.toggleSelect("img_1"); });
      act(() => { result.current.toggleSelect("img_2"); });
      await act(async () => { await result.current.runBatchAction("delete"); });
      expect(mocks.addToast).toHaveBeenCalledWith("error", "imageBed.toast.deletedCleanupPending");
      expect(result.current.selectedIds.size).toBe(0);
    });

    it("clears the selection and leaves batch mode after a batch action", async () => {
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.toggleSelect("img_1"); });
      await act(async () => { await result.current.runBatchAction("delete"); });
      expect(result.current.selectedIds.size).toBe(0);
      expect(result.current.batchMode).toBe(false);
    });

    it("includes the album when moving a batch", async () => {
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.toggleSelect("img_1"); });
      act(() => { result.current.setBatchAlbum("archive"); });
      await act(async () => { await result.current.runBatchAction("moveAlbum"); });
      const call = mocks.post.mock.calls.find((c) => c[0] === "/api/images/batch");
      expect(call![1]).toMatchObject({ action: "moveAlbum", album: "archive" });
    });
  });

  describe("concurrency guards", () => {
    /**
     * The batch guard is a ref, so the second call must be issued before the first settles. A deferred promise
     * built up-front keeps the release deterministic. A second press of the delete dialog is the dialog's to refuse.
     */
    function deferred() {
      let resolve!: (value: unknown) => void;
      const promise = new Promise((r) => { resolve = r; });
      return { promise, resolve };
    }

    it("does not run a second batch action concurrently", async () => {
      const gate = deferred();
      mocks.post.mockImplementation(() => gate.promise);
      const { args } = setup();
      const { result } = renderHook(() => useImageBedActions(args as never));
      act(() => { result.current.toggleSelect("img_1"); });
      await act(async () => {
        const first = result.current.runBatchAction("delete");
        const second = result.current.runBatchAction("delete");
        gate.resolve({});
        await Promise.all([first, second]);
      });
      expect(mocks.post.mock.calls.filter((c) => c[0] === "/api/images/batch")).toHaveLength(1);
    });
  });
});
