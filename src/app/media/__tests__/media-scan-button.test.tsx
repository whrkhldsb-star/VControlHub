import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { csrfFetch } from "@/lib/auth/csrf-client";
import { MediaScanButton } from "../media-scan-button";

vi.mock("@/lib/auth/csrf-client", () => ({
  csrfFetch: vi.fn(),
}));

const refreshMock = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));

const completeIndex = { indexing: { nodes: 1, directories: 5, partial: false, errorCount: 0, reasons: [] } };

describe("MediaScanButton", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("indexes the folders, then scans, and reports what the scan did (S3-6)", async () => {
    const user = userEvent.setup();
    let finishIndexing: (value: unknown) => void = () => undefined;
    vi.mocked(csrfFetch)
      .mockImplementationOnce(() => new Promise((resolve) => { finishIndexing = resolve; }))
      .mockResolvedValueOnce({
        scanned: 4,
        upserted: 3,
        removed: 2,
        created: 1,
        updated: 1,
        unchanged: 1,
        byType: { image: 2, video: 1, audio: 0 },
        durationMs: 120,
      });

    render(<MediaScanButton />);

    await user.click(screen.getByRole("button", { name: "扫描媒体索引" }));

    // The stage under way is named while it runs, instead of one long silent wait.
    expect(await screen.findByText(/第 1 步，共 2 步：正在索引存储文件夹/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "正在扫描…" })).toBeDisabled();
    finishIndexing(completeIndex);

    await waitFor(() => expect(csrfFetch).toHaveBeenNthCalledWith(2, "/api/media?index=0", { method: "POST" }));
    expect(csrfFetch).toHaveBeenNthCalledWith(1, "/api/media?scan=0", { method: "POST" });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "扫描完成：发现 4 个媒体文件，更新 3 条索引，清理 2 条失效索引",
    );
    expect(screen.getByText(/新增 1 条，更新 1 条，未变 1 条；图片 2、视频 1、音频 0；索引了 5 个文件夹/)).toBeInTheDocument();
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  // S3-P1-6: the scan indexes the storage folders first, within limits. When that stopped early the
  // library below is not everything there is, and the page has to say so.
  it("says the index may be partial when the folder indexing stopped at its limit", async () => {
    const user = userEvent.setup();
    vi.mocked(csrfFetch)
      .mockResolvedValueOnce({ indexing: { nodes: 1, directories: 2000, partial: true, errorCount: 0, reasons: ["directoryLimit"] } })
      .mockResolvedValueOnce({ scanned: 4, upserted: 4, removed: 0 });

    render(<MediaScanButton />);
    await user.click(screen.getByRole("button", { name: "扫描媒体索引" }));

    expect(await screen.findByRole("note")).toHaveTextContent("达到本次的时间或数量上限。请在“文件”中打开范围较小的文件夹");
    expect(screen.getByRole("status")).toHaveTextContent("扫描完成：发现 4 个媒体文件");
  });

  it("explains where to resume when the depth limit was reached", async () => {
    vi.mocked(csrfFetch)
      .mockResolvedValueOnce({ indexing: { nodes: 1, directories: 17, partial: true, errorCount: 0, reasons: ["depthLimit"] } })
      .mockResolvedValueOnce({ scanned: 1, upserted: 1 });
    render(<MediaScanButton />, { locale: "en" });
    await userEvent.click(screen.getByRole("button", { name: /scan media index/i }));
    expect(await screen.findByRole("note")).toHaveTextContent("depth limit was reached after 17 folders. Open a deeper folder in Files");
  });

  it("names unreadable folders, and says nothing extra after a complete index", async () => {
    const user = userEvent.setup();
    vi.mocked(csrfFetch)
      .mockResolvedValueOnce({ indexing: { nodes: 2, directories: 12, partial: true, errorCount: 3, reasons: ["errors"] } })
      .mockResolvedValueOnce({ scanned: 1, upserted: 1 })
      .mockResolvedValueOnce({ indexing: { nodes: 2, directories: 15, partial: false, errorCount: 0, reasons: [] } })
      .mockResolvedValueOnce({ scanned: 1, upserted: 0 });

    render(<MediaScanButton />);
    await user.click(screen.getByRole("button", { name: "扫描媒体索引" }));
    expect(await screen.findByRole("note")).toHaveTextContent("其中 3 个文件夹无法读取");

    await user.click(screen.getByRole("button", { name: "扫描媒体索引" }));
    await waitFor(() => expect(screen.queryByRole("note")).not.toBeInTheDocument());
  });

  it("surfaces media scan failures and re-enables the button", async () => {
    const user = userEvent.setup();
    vi.mocked(csrfFetch).mockRejectedValueOnce(new Error("存储索引读取失败"));

    render(<MediaScanButton />);

    await user.click(screen.getByRole("button", { name: "扫描媒体索引" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "存储索引读取失败",
    );
    // A failed first stage does not start the second.
    expect(csrfFetch).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "扫描媒体索引" })).toBeEnabled();
    expect(refreshMock).not.toHaveBeenCalled();
  });
});
