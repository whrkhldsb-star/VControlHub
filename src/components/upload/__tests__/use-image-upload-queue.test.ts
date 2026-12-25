import { act, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, ApiError } from "@/lib/http/api-client";
import { renderHookWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { mediaUploadResumeKey } from "@/lib/upload/content-fingerprint";

import { CHUNKED_THRESHOLD_BYTES, useImageUploadQueue, type ImageUploadTarget } from "../use-image-upload-queue";

const MiB = 1024 * 1024;
const NO_TARGET: ImageUploadTarget = { storageNodeId: "", relativePath: "", album: "" };

function picture(name = "a.png", size = 3) {
  return new File([new Uint8Array(size)], name, { type: "image/png", lastModified: 1_700_000_000_000 });
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    id: "sess", filename: "big.png", mimeType: "image/png", totalSize: 6 * MiB, chunkSize: 3 * MiB, totalChunks: 2,
    receivedChunks: [] as number[], storageNodeId: null, relativePath: null, status: "PENDING", resultImageId: null,
    recoveryRequired: false, ...overrides,
  };
}

/** Takes chunk PUTs and remembers which ones arrived. */
function chunkServer(start = session()) {
  const state = { ...start, receivedChunks: [...start.receivedChunks] };
  const put = vi.spyOn(api, "put").mockImplementation(async (url) => {
    const index = Number(new URL(String(url), "http://localhost").searchParams.get("index"));
    if (!state.receivedChunks.includes(index)) state.receivedChunks.push(index);
    return Response.json({ session: { ...state, status: "UPLOADING" } }) as never;
  });
  return { state, put };
}

function setup() {
  return renderHookWithI18n(() => useImageUploadQueue());
}

describe("useImageUploadQueue", () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("sends a small picture in one request with its album, and its directory only beside a node", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue({});
    const { result } = setup();
    await act(async () => { await result.current.upload([picture("a.png")], { storageNodeId: "node", relativePath: "albums/2026", album: "trip" }); });
    await act(async () => { await result.current.upload([picture("b.png")], { ...NO_TARGET, relativePath: "albums/2026" }); });
    const [first, second] = post.mock.calls.map(([url, body]) => [url, body as FormData] as const);
    expect(first![0]).toBe("/api/images/upload");
    expect(["storageNodeId", "relativePath", "album"].map((name) => first![1].get(name))).toEqual(["node", "albums/2026", "trip"]);
    expect(["storageNodeId", "relativePath", "album"].map((name) => second![1].get(name))).toEqual([null, null, null]);
  });

  it("refuses what is not a picture, and a picture over the 20 MB limit, and says why in its row", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue({});
    const big = picture("big.png");
    Object.defineProperty(big, "size", { value: 21 * MiB });
    const { result } = setup();
    await act(async () => { await result.current.upload([new File(["x"], "notes.txt", { type: "text/plain" }), big], NO_TARGET); });
    expect(post).not.toHaveBeenCalled();
    expect(result.current.progress).toMatchObject({
      success: 0, failure: 2,
      items: [{ status: "error", message: "不是图片文件" }, { status: "error", message: "超过每张 20.0 MB 的上限" }],
    });
  });

  it("goes on after a picture fails, with the server's reason as it was written", async () => {
    // String.replace reads "$&" and "$'" as instructions: a reason quoting such a name came out mangled.
    vi.spyOn(api, "post").mockRejectedValueOnce(new Error("文件 a$&b$'.png 已存在")).mockResolvedValue({});
    const { result } = setup();
    let outcome: unknown;
    await act(async () => { outcome = await result.current.upload([picture("a.png"), picture("b.png")], NO_TARGET); });
    expect(outcome).toEqual({ success: 1, failure: 1 });
    expect(result.current.progress?.items).toMatchObject([
      { name: "a.png", status: "error", message: "文件 a$&b$'.png 已存在" },
      { name: "b.png", status: "success" },
    ]);
    expect(result.current.uploading).toBe(false);
  });

  it("waits out a 429, saying how long, and sends the same picture again", async () => {
    vi.useFakeTimers();
    const post = vi.spyOn(api, "post")
      .mockRejectedValueOnce(new ApiError(429, { code: "RATE_LIMITED", message: "请求过于频繁", retryAfterMs: 2_000 }))
      .mockResolvedValue({});
    const { result } = setup();
    const file = picture("a.png");
    let done: Promise<unknown> | undefined;
    await act(async () => {
      done = result.current.upload([file], NO_TARGET);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.current.progress?.items[0]).toEqual({ name: "a.png", status: "uploading", message: "上传过于频繁，2 秒后自动重试" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await done;
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect((post.mock.calls[1]![1] as FormData).get("file")).toBe(file);
    expect(result.current.progress).toMatchObject({ success: 1, failure: 0, items: [{ status: "success" }] });
  });

  it("sends a picture of 5 MB or more in chunks, and files it into its album once it exists", async () => {
    const { state } = chunkServer();
    const post = vi.spyOn(api, "post").mockImplementation(async (url) => {
      if (url === "/api/images/upload/init") return { session: session() };
      if (url === "/api/images/upload/sess/complete") return { session: { ...state, status: "COMPLETED", resultImageId: "img_42" }, image: { id: "img_42" } };
      if (url === "/api/images/batch") return { updated: 1 };
      throw new Error(`unexpected ${String(url)}`);
    });
    const { result } = setup();
    await act(async () => { await result.current.upload([picture("big.png", 6 * MiB)], { storageNodeId: "node", relativePath: "image-bed", album: "trip" }); });
    expect(state.receivedChunks.sort()).toEqual([0, 1]);
    expect(post.mock.calls.map(([url]) => url)).toEqual(["/api/images/upload/init", "/api/images/upload/sess/complete", "/api/images/batch"]);
    expect(post.mock.calls[0]![1]).toMatchObject({ filename: "big.png", totalSize: 6 * MiB, storageNodeId: "node", relativePath: "image-bed" });
    expect(post.mock.calls[2]![1]).toEqual({ action: "moveAlbum", ids: ["img_42"], album: "trip" });
    expect(result.current.progress?.items[0]).toEqual({ name: "big.png", status: "success" });
    expect(Object.keys(localStorage).filter((key) => key.startsWith("vcMediaUploadSession:"))).toEqual([]);
  });

  it("keeps a chunked picture uploaded when its album cannot be set, and says so", async () => {
    const { state } = chunkServer();
    vi.spyOn(api, "post").mockImplementation(async (url) => {
      if (url === "/api/images/upload/init") return { session: session() };
      if (url === "/api/images/batch") throw new Error("缺少权限");
      return { session: { ...state, status: "COMPLETED" }, image: { id: "img_42" } };
    });
    const { result } = setup();
    let outcome: unknown;
    await act(async () => { outcome = await result.current.upload([picture("big.png", 6 * MiB)], { ...NO_TARGET, album: "trip" }); });
    expect(outcome).toEqual({ success: 1, failure: 0 });
    expect(result.current.progress?.items[0]).toEqual({ name: "big.png", status: "success", message: "已上传，但未能放入相册：缺少权限" });
  });

  it("waits out a 429 before a chunked upload is opened", async () => {
    const { state } = chunkServer();
    const post = vi.spyOn(api, "post")
      .mockRejectedValueOnce(new ApiError(429, { code: "RATE_LIMITED", message: "请求过于频繁", retryAfterMs: 0 }))
      .mockImplementation(async (url) => (url === "/api/images/upload/init"
        ? { session: session() }
        : { session: { ...state, status: "COMPLETED" }, image: { id: "img_42" } }));
    const { result } = setup();
    await act(async () => { await result.current.upload([picture("big.png", 6 * MiB)], NO_TARGET); });
    expect(post.mock.calls.map(([url]) => url)).toEqual(["/api/images/upload/init", "/api/images/upload/init", "/api/images/upload/sess/complete"]);
    expect(result.current.progress).toMatchObject({ success: 1, failure: 0 });
  });

  it("resumes a picture whose chunks were partly sent, and says it resumed", async () => {
    const file = picture("big.png", 6 * MiB);
    localStorage.setItem(await mediaUploadResumeKey(file), JSON.stringify({ sessionId: "sess", filename: file.name, size: file.size, lastModified: file.lastModified }));
    const get = vi.spyOn(api, "get").mockResolvedValue({ session: session({ receivedChunks: [0], status: "UPLOADING" }) });
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    const put = vi.spyOn(api, "put").mockReturnValue(pending as never);
    const post = vi.spyOn(api, "post").mockResolvedValue({ session: session({ receivedChunks: [0, 1], status: "COMPLETED" }), image: { id: "img_7" } });
    const { result } = setup();
    let done: Promise<unknown> | undefined;
    act(() => { done = result.current.upload([file], NO_TARGET); });
    await waitFor(() => expect(result.current.progress?.items[0]?.message).toBe("续传 · 分片 1/2（50%）"));
    await act(async () => {
      release(Response.json({ session: session({ receivedChunks: [0, 1], status: "UPLOADING" }) }));
      await done;
    });
    expect(get).toHaveBeenCalledWith("/api/images/upload/sess", expect.anything());
    expect(put).toHaveBeenCalledTimes(1);
    expect(String(put.mock.calls[0]![0])).toContain("index=1");
    expect(post.mock.calls.map(([url]) => url)).toEqual(["/api/images/upload/sess/complete"]);
    expect(result.current.progress?.items[0]?.status).toBe("success");
  });

  it.each(["FINALIZING", "REVIEW", "NETWORK", "COMPLETED"])("does not finish a picture again after %s", async (status) => {
    const file = picture("retained.png", CHUNKED_THRESHOLD_BYTES);
    const key = await mediaUploadResumeKey(file);
    localStorage.setItem(key, JSON.stringify({ sessionId: "retained", filename: file.name, size: file.size, lastModified: file.lastModified }));
    const get = vi.spyOn(api, "get").mockImplementation(async () => {
      if (status === "NETWORK") throw new Error("connection lost");
      return {
        session: session({
          id: "retained", totalSize: file.size, chunkSize: file.size, totalChunks: 1, receivedChunks: [0],
          status: status === "REVIEW" ? "FAILED" : status, recoveryRequired: status === "REVIEW",
          resultImageId: status === "COMPLETED" ? "existing-image" : null,
        }),
      };
    });
    const post = vi.spyOn(api, "post");
    const { result } = setup();
    let outcome: unknown;
    await act(async () => { outcome = await result.current.upload([file], NO_TARGET); });
    expect(outcome).toEqual(status === "COMPLETED" ? { success: 1, failure: 0 } : { success: 0, failure: 1 });
    expect(get).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    expect(localStorage.getItem(key) === null).toBe(status === "COMPLETED");
  });

  it("ignores a second selection while one is uploading, and takes the next one after", async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => { release = resolve; });
    const post = vi.spyOn(api, "post").mockReturnValueOnce(pending as never).mockResolvedValue({});
    const { result } = setup();
    await act(async () => {
      const first = result.current.upload([picture("a.png")], NO_TARGET);
      await expect(result.current.upload([picture("b.png")], NO_TARGET)).resolves.toBeNull();
      release({});
      await first;
    });
    await act(async () => { await result.current.upload([picture("c.png")], NO_TARGET); });
    expect(post.mock.calls.map(([, body]) => ((body as FormData).get("file") as File).name)).toEqual(["a.png", "c.png"]);
  });
});
