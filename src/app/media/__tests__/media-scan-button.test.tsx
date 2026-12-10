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

describe("MediaScanButton", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("runs the media scan API and reports scanned/upserted counts", async () => {
    const user = userEvent.setup();
    vi.mocked(csrfFetch).mockResolvedValueOnce({
      scanned: 4,
      upserted: 3,
      removed: 2,
    });

    render(<MediaScanButton />);

    await user.click(screen.getByRole("button", { name: "扫描媒体索引" }));

    await waitFor(() =>
      expect(csrfFetch).toHaveBeenCalledWith("/api/media", { method: "POST" }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "扫描完成：发现 4 个媒体文件，更新 3 条索引，清理 2 条失效索引",
    );
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  // S3-P1-6: the scan indexes the storage folders first, within limits. When that stopped early the
  // library below is not everything there is, and the page has to say so.
  it("says the index may be partial when the folder indexing stopped at its limit", async () => {
    const user = userEvent.setup();
    vi.mocked(csrfFetch).mockResolvedValueOnce({
      scanned: 4, upserted: 4, removed: 0,
      indexing: { nodes: 1, directories: 2000, partial: true, errorCount: 0, reasons: ["directoryLimit"] },
    });

    render(<MediaScanButton />);
    await user.click(screen.getByRole("button", { name: "扫描媒体索引" }));

    expect(await screen.findByRole("note")).toHaveTextContent("文件索引可能不完整：本次已索引 2000 个文件夹后达到上限");
    expect(screen.getByRole("status")).toHaveTextContent("扫描完成：发现 4 个媒体文件");
  });

  it("names unreadable folders, and says nothing extra after a complete index", async () => {
    const user = userEvent.setup();
    vi.mocked(csrfFetch)
      .mockResolvedValueOnce({ scanned: 1, upserted: 1, indexing: { nodes: 2, directories: 12, partial: true, errorCount: 3, reasons: ["errors"] } })
      .mockResolvedValueOnce({ scanned: 1, upserted: 0, indexing: { nodes: 2, directories: 15, partial: false, errorCount: 0, reasons: [] } });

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
    expect(screen.getByRole("button", { name: "扫描媒体索引" })).toBeEnabled();
    expect(refreshMock).not.toHaveBeenCalled();
  });
});
