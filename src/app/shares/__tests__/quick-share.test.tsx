import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuickShareProvider } from "@/components/storage/quick-share-provider";
import { StorageUploadProvider, useStorageUploads } from "@/components/storage/storage-upload-provider";
import { api, ApiError } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { QuickShare } from "../quick-share";
import { ShareRowActions } from "../share-row-actions";
import { announceShareChange } from "@/components/storage/use-share-results";
import * as chunked from "@/components/storage/storage-chunked-upload";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const nodes = [
  { id: "other", name: "Other drive", isDefault: false },
  { id: "home", name: "Home drive", isDefault: true },
];
const uploadLabel = "选择文件或拖到这里，上传并分享";
function Workspace({ show = true, team = "team" }: { show?: boolean; team?: string }) {
  return (
    <StorageUploadProvider key={team} scope={`user:${team}`} identity={{ expectedUserId: "user", expectedTeamId: team }}>
      <QuickShareProvider userId="user" teamId={team}>
        <DriveUpload />
        {show && <QuickShare nodes={nodes} directory="QuickShare" />}
      </QuickShareProvider>
    </StorageUploadProvider>
  );
}
const panel = () => render(<Workspace />);

function DriveUpload() {
  const queue = useStorageUploads();
  return <button onClick={() => queue.enqueue([{ file: new File(["private"], "private.txt"), path: "private.txt", replace: false }], "home")}>Drive upload</button>;
}

afterEach(() => {
  vi.restoreAllMocks();
  router.refresh.mockClear();
});

describe("quick share", () => {
  it("removes precisely the revoked link and keeps the URL available until revocation succeeds", async () => {
    const user = userEvent.setup();
    const revoked = Promise.withResolvers<void>();
    vi.spyOn(api, "delete").mockReturnValueOnce(revoked.promise);
    vi.spyOn(api, "post").mockImplementation(async (url, body) => {
      if (url === "/api/storage/local") return { relativePath: (body as FormData).get("relativePath"), size: 1 };
      const id = (body as { path: string }).path.split("/").pop();
      return { token: `token-${id}`, share: { id, expiresAt: null } };
    });
    render(<><Workspace /><ShareRowActions id="first" revoked={false} /></>);
    await user.upload(screen.getByLabelText(uploadLabel), [new File(["1"], "first"), new File(["2"], "second")]);
    await waitFor(() => expect(screen.getAllByRole("link")).toHaveLength(2));
    await user.click(screen.getByRole("button", { name: "撤销" }));
    await user.click(screen.getByRole("button", { name: "确认撤销" }));
    expect(screen.getByText(/token-first/)).toBeVisible();
    await act(async () => revoked.resolve());
    expect(screen.queryByText(/token-first/)).toBeNull();
    expect(screen.getByText(/token-second/)).toBeVisible();
  });

  it("honours a changed expiry even when the share card is away", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(api, "post")
        .mockResolvedValueOnce({ relativePath: "QuickShare/file.txt", size: 1 })
        .mockResolvedValueOnce({ token: "short", share: { id: "s", expiresAt: new Date(Date.now() + 5000).toISOString() } });
      const view = panel();
      await act(async () => { fireEvent.change(screen.getByLabelText(uploadLabel), { target: { files: [new File(["a"], "file.txt")] } }); });
      act(() => announceShareChange("s", new Date(Date.now() + 10000).toISOString()));
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(screen.getByText(/\/share\/short/)).toBeVisible();
      view.rerender(<Workspace show={false} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      view.rerender(<Workspace />);
      expect(screen.queryByRole("link")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares the confirmed upload on its original node and keeps the link available to copy", async () => {
    const user = userEvent.setup();
    const upload = Promise.withResolvers<{ relativePath: string; size: number }>();
    const post = vi.spyOn(api, "post").mockReturnValueOnce(upload.promise).mockResolvedValueOnce({ token: "first-link" });
    panel();
    const select = screen.getByRole("combobox", { name: "上传到存储节点" });
    expect(select).toHaveValue("home");
    const file = new File(["example"], "report.txt");
    await user.upload(screen.getByLabelText(uploadLabel), file);
    expect(post).toHaveBeenCalledExactlyOnceWith("/api/storage/local", expect.any(FormData), { expectedUserId: "user", expectedTeamId: "team" });
    const body = post.mock.calls[0]![1] as FormData;
    expect(body.get("storageNodeId")).toBe("home");
    expect(body.get("ifExists")).toBe("fail");
    expect(body.get("relativePath")).toMatch(/^QuickShare\/[^/]+\/report\.txt$/);
    await user.selectOptions(select, "other");
    await act(async () => upload.resolve({ relativePath: "QuickShare/confirmed/report.txt", size: 7 }));
    const link = await screen.findByRole("link");
    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenLastCalledWith("/api/share-links", {
      storageNodeId: "home", path: "QuickShare/confirmed/report.txt", entryType: "FILE", quick: true, requestId: expect.any(String),
    }, { signal: expect.any(AbortSignal), expectedUserId: "user", expectedTeamId: "team" });
    expect(link).toHaveAttribute("href", `${location.origin}/share/first-link`);
    await user.click(screen.getByRole("button", { name: "复制链接" }));
    expect(await navigator.clipboard.readText()).toBe(link.textContent);
    await waitFor(() => expect(router.refresh).toHaveBeenCalledOnce());
  });

  it("keeps both same-name uploads separate and retries just the failed link", async () => {
    const user = userEvent.setup();
    const post = vi.spyOn(api, "post")
      .mockImplementationOnce(async (_url, body) => ({ relativePath: (body as FormData).get("relativePath"), size: 1 }))
      .mockResolvedValueOnce({ token: "kept" })
      .mockImplementationOnce(async (_url, body) => ({ relativePath: (body as FormData).get("relativePath"), size: 1 }))
      .mockRejectedValueOnce(new Error("Try later"))
      .mockResolvedValueOnce({ token: "recovered" });
    panel();
    const drop = screen.getByRole("button", { name: uploadLabel });
    fireEvent.drop(drop, { dataTransfer: { files: [new File(["a"], "same.txt")] } });
    expect(await screen.findByText(/\/share\/kept/)).toBeVisible();
    fireEvent.drop(drop, { dataTransfer: { files: [new File(["b"], "same.txt")] } });
    await user.click(await screen.findByRole("button", { name: "重新生成链接" }));
    expect(await screen.findByText(/\/share\/recovered/)).toBeVisible();
    expect(screen.getByText(/\/share\/kept/)).toBeVisible();
    expect(post.mock.calls.map(([url]) => url)).toEqual([
      "/api/storage/local", "/api/share-links", "/api/storage/local", "/api/share-links", "/api/share-links",
    ]);
    expect(post.mock.calls[1]![1]).not.toEqual(post.mock.calls[3]![1]);
    expect(post.mock.calls[4]![1]).toEqual(post.mock.calls[3]![1]);
  });

  it("finishes work away from the page, restores the link once and can hide it", async () => {
    const upload = Promise.withResolvers<{ relativePath: string; size: number }>();
    const post = vi.spyOn(api, "post").mockReturnValueOnce(upload.promise).mockResolvedValueOnce({ token: "away" });
    const view = panel();
    fireEvent.change(screen.getByLabelText(uploadLabel), { target: { files: [new File(["x"], "song.wav")] } });
    view.rerender(<Workspace show={false} />);
    await act(async () => upload.resolve({ relativePath: "QuickShare/confirmed/song.wav", size: 1 }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    view.rerender(<Workspace />);
    expect(await screen.findByText(/\/share\/away/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "隐藏已生成的链接" }));
    view.rerender(<Workspace show={false} />);
    view.rerender(<Workspace />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("preserves both namesakes from a single drop and forgets their links when the customer changes", async () => {
    const paths: string[] = [];
    vi.spyOn(api, "post").mockImplementation(async (url, body) => {
      if (url === "/api/storage/local") return { relativePath: (body as FormData).get("relativePath"), size: 1 };
      paths.push((body as { path: string }).path);
      return { token: `result-${paths.length}` };
    });
    const view = panel();
    const files = [new File(["a"], "same.txt"), new File(["b"], "same.txt")];
    fireEvent.drop(screen.getByRole("button", { name: uploadLabel }), { dataTransfer: { files } });
    await waitFor(() => expect(screen.getAllByRole("link")).toHaveLength(2));
    expect(new Set(paths).size).toBe(2);
    for (const path of paths) expect(path).toMatch(/^QuickShare\/[^/]+\/same\.txt$/);
    view.rerender(<Workspace team="other" />);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it.each([false, true])("waits out a publishing limit only in the same customer scope (switch: %s)", async (switchTeam) => {
    const post = vi.spyOn(api, "post")
      .mockResolvedValueOnce({ relativePath: "QuickShare/item.txt", size: 1 })
      .mockRejectedValueOnce(new ApiError(429, { retryAfterMs: 60_000 }))
      .mockResolvedValueOnce({ token: "after-limit" });
    const view = panel();
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.change(screen.getByLabelText(uploadLabel), { target: { files: [new File(["a"], "item.txt")] } });
      });
      expect(screen.getByText(/稍后会自动重试/)).toBeVisible();
      if (switchTeam) view.rerender(<Workspace team="other" />);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      if (switchTeam) {
        expect(post).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole("link")).toBeNull();
      } else {
        expect(screen.getByText(/\/share\/after-limit/)).toBeVisible();
        expect(post.mock.calls.map(([url]) => url)).toEqual(["/api/storage/local", "/api/share-links", "/api/share-links"]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("can stop a rate-limit wait without deleting the upload or publishing later", async () => {
    const post = vi.spyOn(api, "post")
      .mockResolvedValueOnce({ relativePath: "QuickShare/item.txt", size: 1 })
      .mockRejectedValueOnce(new ApiError(429, { retryAfterMs: 60_000 }));
    panel();
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.change(screen.getByLabelText(uploadLabel), { target: { files: [new File(["a"], "item.txt")] } });
      });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "停止等待" })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
      expect(screen.getByText(/文件保留在 QuickShare\/item.txt/)).toBeVisible();
      expect(post).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole("link")).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("keeps cleanup failures visible in the share panel until cancellation succeeds", async () => {
    const user = userEvent.setup();
    const cleanup = Promise.withResolvers<void>();
    const upload = vi.spyOn(chunked, "uploadStorageFileChunked").mockRejectedValueOnce(new Error("interrupted"));
    const cancel = vi.spyOn(chunked, "cancelStorageFileUpload").mockReturnValueOnce(cleanup.promise).mockResolvedValueOnce();
    panel();
    const file = new File([new Uint8Array(chunked.STORAGE_CHUNKED_THRESHOLD_BYTES)], "large.bin");
    await user.upload(screen.getByLabelText(uploadLabel), file);
    await user.click(await screen.findByRole("button", { name: "取消上传" }));
    expect(screen.getByText("正在取消")).toBeVisible();
    await act(async () => cleanup.reject(new Error("cleanup failed")));
    expect(await screen.findByText("cleanup failed")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(screen.queryByText("cleanup failed")).toBeNull();
    expect(upload).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("offers the exact receipt when a link was created but its one-time response was lost", async () => {
    const user = userEvent.setup();
    const post = vi.spyOn(api, "post")
      .mockResolvedValueOnce({ relativePath: "QuickShare/item.txt", size: 1 })
      .mockRejectedValueOnce(new TypeError("unanswered"))
      .mockImplementationOnce(async (_url, body) => {
        throw new ApiError(409, { message: "already created", details: { shareRequestId: (body as { requestId: string }).requestId } });
      });
    panel();
    await user.upload(screen.getByLabelText(uploadLabel), new File(["a"], "item.txt"));
    const receipt = await screen.findByRole("link", { name: "核对本次分享" });
    const { requestId } = post.mock.calls[1]![1] as { requestId: string };
    expect(receipt).toHaveAttribute("href", `/shares?requestId=${requestId}#share-records`);
    expect(receipt).toHaveAttribute("target", "_blank");
    await user.click(screen.getByRole("button", { name: "重新生成链接" }));
    expect(await screen.findByText(/already created/)).toBeVisible();
    expect(post.mock.calls[2]![1]).toEqual(post.mock.calls[1]![1]);
    expect(screen.queryByRole("button", { name: "重新生成链接" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "移除此提示" }));
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("does not publish a failed upload or a dropped directory", async () => {
    const post = vi.spyOn(api, "post").mockRejectedValueOnce(new ApiError(403, { message: "Write denied" }));
    panel();
    const drop = screen.getByRole("button", { name: uploadLabel });
    const files = [new File(["x"], "file.txt")];
    fireEvent.drop(drop, { dataTransfer: { files, items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }] } });
    expect(post).not.toHaveBeenCalled();
    fireEvent.drop(drop, { dataTransfer: { files } });
    await waitFor(() => expect(screen.getByText("Write denied")).toBeVisible());
    expect(post).toHaveBeenCalledOnce();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("publishes only the selected files when the drive shares the same upload queue", async () => {
    const post = vi.spyOn(api, "post").mockImplementation(async (url, body) => {
      if (url === "/api/storage/local") return { relativePath: (body as FormData).get("relativePath"), size: 1 };
      return { token: (body as { path: string }).path.split("/").pop() };
    });
    panel();
    fireEvent.click(screen.getByText("Drive upload"));
    fireEvent.change(screen.getByLabelText(uploadLabel), { target: { files: [new File(["a"], "one.txt"), new File(["b"], "two.txt")] } });
    expect(await screen.findByText(/\/share\/one.txt/)).toBeVisible();
    expect(await screen.findByText(/\/share\/two.txt/)).toBeVisible();
    expect(post.mock.calls.filter(([url]) => url === "/api/share-links")).toHaveLength(2);
    expect(screen.queryByText(/private.txt/)).toBeNull();
  });
});
