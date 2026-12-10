import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/api-client-error";

/**
 * Tests for `useImageBedActions`.
 *
 * The bug these were written against: the upload album was taken from the page's
 * **search box**. `q` is a substring query matched against filename,
 * relativePath *and* album (see `/api/images/list`), so after searching for
 * "cover" every subsequent upload was filed into an album literally named
 * "cover" — silently, with no field on screen saying so. The album now comes
 * from `uploadForm.album`, which has its own input.
 *
 * Beyond that, the destructive paths get the attention: batch delete must refuse
 * an empty selection, must not fire twice on a double click, and a failed single
 * delete must leave the dialog dismissible rather than wedging `deleting`.
 */
const mocks = vi.hoisted(() => ({ csrfFetch: vi.fn(), addToast: vi.fn() }));

vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: mocks.csrfFetch }));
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

function imageFile(name = "a.png") {
	return new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });
}

/** FileList-ish object accepted by handleUpload. */
function fileList(files: File[]) {
	// `handleUpload` iterates with Array.from, so index keys plus `length` and
	// `item` are enough. Spread first so the explicit `length` wins.
	return {
		...files,
		length: files.length,
		item: (i: number) => files[i] ?? null,
	} as unknown as FileList;
}

describe("useImageBedActions", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.csrfFetch.mockReset();
		mocks.csrfFetch.mockResolvedValue({});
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

	describe("upload album", () => {
		it("does not use the search text as the album", async () => {
			// The regression: searching "cover" then uploading filed the image into
			// an album called "cover".
			const { args } = setup({ search: "cover" });
			const { result } = renderHook(() => useImageBedActions(args as never));
			await act(async () => { await result.current.handleUpload(fileList([imageFile()])); });
			const call = mocks.csrfFetch.mock.calls.find((c) => c[0] === "/api/images/upload");
			const body = call![1].body as FormData;
			expect(body.get("album")).toBeNull();
		});

		it("uses the dedicated album field when one is set", async () => {
			const { args } = setup({ search: "cover" });
			const { result } = renderHook(() => useImageBedActions(args as never));
			act(() => { result.current.setUploadForm((form) => ({ ...form, album: "  vacation  " })); });
			await act(async () => { await result.current.handleUpload(fileList([imageFile()])); });
			const call = mocks.csrfFetch.mock.calls.find((c) => c[0] === "/api/images/upload");
			expect((call![1].body as FormData).get("album")).toBe("vacation");
		});

		it("omits a whitespace-only album rather than creating one named ' '", async () => {
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			act(() => { result.current.setUploadForm((form) => ({ ...form, album: "   " })); });
			await act(async () => { await result.current.handleUpload(fileList([imageFile()])); });
			const call = mocks.csrfFetch.mock.calls.find((c) => c[0] === "/api/images/upload");
			expect((call![1].body as FormData).get("album")).toBeNull();
		});

		it("forwards the storage node and relative path when set", async () => {
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			act(() => {
				result.current.setUploadForm((form) => ({ ...form, storageNodeId: "node_1", relativePath: "img/2026" }));
			});
			await act(async () => { await result.current.handleUpload(fileList([imageFile()])); });
			const body = mocks.csrfFetch.mock.calls.find((c) => c[0] === "/api/images/upload")![1].body as FormData;
			expect(body.get("storageNodeId")).toBe("node_1");
			expect(body.get("relativePath")).toBe("img/2026");
		});

		it("rejects a non-image without calling the API", async () => {
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			const notImage = new File(["x"], "notes.txt", { type: "text/plain" });
			await act(async () => { await result.current.handleUpload(fileList([notImage])); });
			expect(mocks.csrfFetch.mock.calls.filter((c) => c[0] === "/api/images/upload")).toHaveLength(0);
		});

		it("rejects a file over the 20MB cap without calling the API", async () => {
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			const big = new File([new Uint8Array(1)], "big.png", { type: "image/png" });
			Object.defineProperty(big, "size", { value: 21 * 1024 * 1024 });
			await act(async () => { await result.current.handleUpload(fileList([big])); });
			expect(mocks.csrfFetch.mock.calls.filter((c) => c[0] === "/api/images/upload")).toHaveLength(0);
		});

		// S3-P1-4: the sixth picture of a selection used to fail for good on the upload rate limit.
		it("waits out a 429 and sends the same picture again", async () => {
			vi.useFakeTimers();
			try {
				mocks.csrfFetch
					.mockRejectedValueOnce(new ApiError(429, { code: "RATE_LIMITED", message: "请求过于频繁", retryAfterMs: 2_000 }))
					.mockResolvedValue({});
				const fill = (key: string, vars?: Record<string, string | number>) =>
					key === "imageBedPage.queue.rateLimited" ? `wait ${String(vars?.seconds)}s` : key;
				const { args } = setup({ t: fill });
				const { result } = renderHook(() => useImageBedActions(args as never));
				let done: Promise<void> | undefined;
				await act(async () => {
					done = result.current.handleUpload(fileList([imageFile("a.png")]));
					await vi.advanceTimersByTimeAsync(0);
				});
				// Refused once: the item says it is waiting, and how long.
				expect(mocks.csrfFetch.mock.calls.filter((c) => c[0] === "/api/images/upload")).toHaveLength(1);
				expect(result.current.uploadProgress?.queue[0]).toMatchObject({ status: "uploading", message: "wait 2s" });

				await act(async () => {
					await vi.advanceTimersByTimeAsync(2_000);
					await done;
				});
				const uploads = mocks.csrfFetch.mock.calls.filter((c) => c[0] === "/api/images/upload");
				expect(uploads).toHaveLength(2);
				// The same form, picture included.
				expect(uploads[1]![1].body).toBe(uploads[0]![1].body);
				expect(result.current.uploadProgress).toMatchObject({ success: 1, failure: 0 });
				expect(result.current.uploadProgress?.queue[0]?.status).toBe("success");
			} finally {
				vi.useRealTimers();
			}
		});

		it("continues the queue after one upload fails", async () => {
			mocks.csrfFetch.mockRejectedValueOnce(new Error("node full")).mockResolvedValue({});
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			await act(async () => {
				await result.current.handleUpload(fileList([imageFile("a.png"), imageFile("b.png")]));
			});
			expect(mocks.csrfFetch.mock.calls.filter((c) => c[0] === "/api/images/upload")).toHaveLength(2);
		});
	});

	describe("what a failure says", () => {
		// `t` here returns the key and ignores the values, so the queue message is checked with a real template.
		const fill = (key: string, vars?: Record<string, string | number>) =>
			key === "imageBedPage.queue.failedPrefix" ? `失败：${String(vars?.message)}` : key;

		it("puts the server's reason for a failed upload into the queue as it is written", async () => {
			// String.replace reads "$&" and "$'" in the inserted text as instructions: a reason that quotes a file
			// name like "a$&b.png" came out as "a{message}b.png".
			mocks.csrfFetch.mockRejectedValueOnce(new Error("文件 a$&b$'.png 已存在"));
			const { args } = setup({ t: fill });
			const { result } = renderHook(() => useImageBedActions(args as never));
			await act(async () => {
				await result.current.handleUpload(fileList([imageFile("a.png")]));
			});
			expect(result.current.uploadProgress?.queue[0]?.message).toBe("失败：文件 a$&b$'.png 已存在");
		});

		it("says why a delete, a batch action or the statistics failed", async () => {
			// "删除出错" / "批量操作出错" / "获取统计信息失败" alone, whatever the server answered.
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));

			mocks.csrfFetch.mockRejectedValueOnce(new Error("只能删除自己上传的图片"));
			act(() => { result.current.requestDelete(args.images[0] as never); });
			await act(async () => { await result.current.confirmDelete(); });
			expect(mocks.addToast).toHaveBeenLastCalledWith("error", "imageBed.toast.deleteError: 只能删除自己上传的图片");

			mocks.csrfFetch.mockRejectedValueOnce(new Error("请求过于频繁"));
			act(() => { result.current.toggleSelect("img_1"); });
			await act(async () => { await result.current.runBatchAction("togglePublic"); });
			expect(mocks.addToast).toHaveBeenLastCalledWith("error", "imageBed.toast.batchError: 请求过于频繁");

			mocks.csrfFetch.mockRejectedValueOnce(new Error("缺少权限: image:read"));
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
			expect(mocks.csrfFetch).not.toHaveBeenCalled();
		});

		it("deletes the staged image and refreshes the current page", async () => {
			const { state, args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			act(() => { result.current.requestDelete(args.images[0] as never); });
			await act(async () => { await result.current.confirmDelete(); });
			expect(mocks.csrfFetch).toHaveBeenCalledWith("/api/images/img_1", { method: "DELETE" });
			expect(result.current.pendingDelete).toBeNull();
			expect(state.fetched).toContain(1);
		});

		it("keeps the dialog open and clears the busy flag when a delete fails", async () => {
			// `deleting` gates the confirm button's label and blocks backdrop
			// dismissal; leaking it true would wedge the dialog with no way out.
			mocks.csrfFetch.mockRejectedValue(new Error("permission denied"));
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			act(() => { result.current.requestDelete(args.images[0] as never); });
			await act(async () => { await result.current.confirmDelete(); });
			expect(result.current.deleting).toBe(false);
			expect(result.current.pendingDelete).not.toBeNull();
		});

		it("sends the selected ids for a batch delete", async () => {
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			act(() => { result.current.toggleSelect("img_1"); });
			act(() => { result.current.toggleSelect("img_2"); });
			act(() => { result.current.requestBatchDelete(); });
			await act(async () => { await result.current.confirmDelete(); });
			const call = mocks.csrfFetch.mock.calls.find((c) => c[0] === "/api/images/batch");
			expect(JSON.parse(call![1].body as string)).toEqual({ action: "delete", ids: ["img_1", "img_2"] });
			expect(result.current.pendingDelete).toBeNull();
		});

		it("retains the batch confirmation and selection after a failed request so it can be retried", async () => {
			mocks.csrfFetch.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue({ deleted: 1 });
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			act(() => { result.current.toggleSelect("img_1"); });
			act(() => { result.current.requestBatchDelete(); });
			await act(async () => { await result.current.confirmDelete(); });
			expect(result.current.pendingDelete).toMatchObject({ type: "batch", count: 1 });
			expect(result.current.selectedIds.has("img_1")).toBe(true);
			expect(result.current.deleting).toBe(false);
			expect(mocks.addToast).toHaveBeenCalledWith("error", "imageBed.toast.batchError: unavailable");
			await act(async () => { await result.current.confirmDelete(); });
			expect(result.current.pendingDelete).toBeNull();
			expect(result.current.selectedIds.size).toBe(0);
		});

		it("keeps the images a batch delete could not remove selected, and says so", async () => {
			// 207: one of two deleted. The page said "succeeded", left batch
			// mode and cleared the selection, so the failed one had to be found again.
			mocks.csrfFetch.mockResolvedValueOnce({ success: false, partial: true, deleted: 1, failedFileIds: ["img_2"] });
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
			mocks.csrfFetch.mockResolvedValueOnce({ success: false, deleted: true, cleanupPending: true, cleanupFailures: ["imageBed"] });
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			act(() => { result.current.requestDelete(args.images[0] as never); });
			await act(async () => { await result.current.confirmDelete(); });
			expect(mocks.addToast).toHaveBeenCalledWith("error", "imageBed.toast.deletedCleanupPending");
			expect(result.current.pendingDelete).toBeNull();
		});

		it("warns when a batch of deleted images left a storage copy behind", async () => {
			// 207 with nothing failed: the images are gone, a copy in a storage folder is not.
			mocks.csrfFetch.mockResolvedValueOnce({ deleted: 2, filesDeleted: 2, failedFileIds: [], linkedCleanupFailures: ["img_1"], cleanupPending: true });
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
			const call = mocks.csrfFetch.mock.calls.find((c) => c[0] === "/api/images/batch");
			expect(JSON.parse(call![1].body as string)).toMatchObject({ action: "moveAlbum", album: "archive" });
		});
	});

	describe("concurrency guards", () => {
		/**
		 * Both guards are refs (`deletingRef` is the `deleting` state check plus the
		 * early return; `batchBusyRef` is an explicit ref), so the second call must
		 * be issued before the first settles. A deferred promise built up-front —
		 * rather than one whose resolver is captured inside its own executor — keeps
		 * the release deterministic.
		 */
		function deferred() {
			let resolve!: (value: unknown) => void;
			const promise = new Promise((r) => { resolve = r; });
			return { promise, resolve };
		}

		it("ignores a second confirm while the first delete is in flight", async () => {
			// Double-clicking Confirm must not issue two DELETEs.
			const gate = deferred();
			mocks.csrfFetch.mockImplementation(() => gate.promise);
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			act(() => { result.current.requestDelete(args.images[0] as never); });
			await act(async () => {
				const first = result.current.confirmDelete();
				const second = result.current.confirmDelete();
				gate.resolve({});
				await Promise.all([first, second]);
			});
			expect(mocks.csrfFetch.mock.calls.filter((c) => c[0] === "/api/images/img_1")).toHaveLength(1);
		});

		it("does not run a second batch action concurrently", async () => {
			const gate = deferred();
			mocks.csrfFetch.mockImplementation(() => gate.promise);
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			act(() => { result.current.toggleSelect("img_1"); });
			await act(async () => {
				const first = result.current.runBatchAction("delete");
				const second = result.current.runBatchAction("delete");
				gate.resolve({});
				await Promise.all([first, second]);
			});
			expect(mocks.csrfFetch.mock.calls.filter((c) => c[0] === "/api/images/batch")).toHaveLength(1);
		});

		it("ignores overlapping uploads and permits a later upload after failure", async () => {
			const gate = deferred();
			mocks.csrfFetch.mockImplementationOnce(() => gate.promise).mockRejectedValueOnce(new Error("full"));
			const { args } = setup();
			const { result } = renderHook(() => useImageBedActions(args as never));
			await act(async () => {
				const first = result.current.handleUpload([imageFile()]);
				const second = result.current.handleUpload([imageFile()]);
				gate.resolve({});
				await Promise.all([first, second]);
			});
			expect(mocks.csrfFetch).toHaveBeenCalledTimes(1);
			await act(async () => { await result.current.handleUpload([imageFile()]); });
			expect(result.current.uploading).toBe(false);
			await act(async () => { await result.current.handleUpload([imageFile()]); });
			expect(mocks.csrfFetch).toHaveBeenCalledTimes(3);
		});
	});
});
