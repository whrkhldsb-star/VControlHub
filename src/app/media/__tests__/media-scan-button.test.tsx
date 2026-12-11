import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { MediaScanButton } from "../media-scan-button";

vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: vi.fn() }));
const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const url = "/api/media?job=1";
const base = { id: "job1", startedAt: new Date().toISOString(), error: null };
const running = (stage: string) => ({ job: { ...base, status: "RUNNING", stage, result: null } });
function complete(directories = 5, reasons: string[] = [], errorCount = 0) {
  return { job: { ...base, status: "COMPLETED", result: { scanned: 4, upserted: 3, removed: 2, created: 1, updated: 1, unchanged: 1,
    byType: { image: 2, video: 1, audio: 0 }, durationMs: 12670, indexing: { nodes: 1, directories, partial: reasons.length > 0, errorCount, reasons } } } };
}

describe("MediaScanButton", () => {
  beforeEach(() => { vi.mocked(csrfFetch).mockReset(); router.refresh.mockClear(); });

  it("enqueues once, reopens the existing job, shows both stages and the persisted counters", async () => {
    const user = userEvent.setup();
    let finish!: (value: unknown) => void;
    vi.mocked(csrfFetch).mockResolvedValueOnce({ job: null }).mockResolvedValueOnce(running("indexing"))
      .mockImplementationOnce(() => new Promise(() => {}));
    const view = render(<MediaScanButton />);
    expect(csrfFetch).toHaveBeenCalledWith(url, expect.objectContaining({ params: { scope: "all" } }));
    await user.click(screen.getByRole("button", { name: "扫描媒体索引" }));
    expect(await screen.findByText(/第 1 步，共 2 步：正在索引存储文件夹/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "正在扫描…" })).toBeDisabled();
    expect(csrfFetch).toHaveBeenCalledWith(expect.stringMatching(/\/api\/media\?job=1&requestKey=.+/), { method: "POST", expectedTeamId: null });
    const expectPoll = () => expect(csrfFetch).toHaveBeenLastCalledWith(url + "&id=job1", expect.objectContaining({ signal: expect.any(AbortSignal), params: { scope: "all" } }));
    // Rendering the stage precedes the polling effect. Check the actual request before unmounting.
    await waitFor(expectPoll);
    const signal = vi.mocked(csrfFetch).mock.calls.at(-1)?.[1]?.signal;
    view.unmount(); expect(signal?.aborted).toBe(true);

    vi.mocked(csrfFetch).mockResolvedValueOnce(running("scanning")).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<MediaScanButton />);
    expect(await screen.findByText(/第 2 步，共 2 步：正在扫描媒体文件/)).toBeInTheDocument();
    await waitFor(expectPoll);
    await act(async () => finish(complete()));
    expect(screen.getByRole("status")).toHaveTextContent("扫描完成：发现 4 个媒体文件，更新 3 条索引，清理 2 条失效索引");
    expect(screen.getByText(/新增 1 条，更新 1 条，未变 1 条；图片 2、视频 1、音频 0；索引了 5 个文件夹，用时 13 秒/)).toBeInTheDocument();
    expect(vi.mocked(csrfFetch).mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(router.refresh).toHaveBeenCalledOnce();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it.each([
    ["directoryLimit", "time or folder limit was reached after 17 folders"],
    ["timeLimit", "time or folder limit was reached after 17 folders"],
    ["depthLimit", "depth limit was reached after 17 folders. Open a deeper folder in Files"],
  ])("restores %s and per-folder errors from a completed scan", async (reason, explanation) => {
    vi.mocked(csrfFetch).mockResolvedValueOnce(complete(17, [reason, "errors"], 3));
    render(<MediaScanButton />, { locale: "en" });
    expect(await screen.findByRole("note")).toHaveTextContent(explanation);
    expect(screen.getByRole("note")).toHaveTextContent("3 could not be read");
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("reports an execution failure and permits a new scan", async () => {
    vi.mocked(csrfFetch).mockResolvedValueOnce(running("scanning"))
      .mockResolvedValueOnce({ job: { ...base, status: "FAILED", error: "Permission revoked" } });
    render(<MediaScanButton />, { locale: "en" });
    expect(await screen.findByRole("alert")).toHaveTextContent("Permission revoked");
    expect(screen.getByRole("button", { name: "Scan media index" })).toBeEnabled();
  });

  it("reuses the admission token after a lost POST response", async () => {
    vi.mocked(csrfFetch).mockResolvedValueOnce({ job: null }).mockRejectedValueOnce(new Error("Network unavailable"))
      .mockResolvedValueOnce(complete());
    render(<MediaScanButton />, { locale: "en" });
    await userEvent.click(screen.getByRole("button", { name: "Scan media index" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Network unavailable");
    await userEvent.click(screen.getByRole("button", { name: "Scan media index" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Scan complete"));
    const posts = vi.mocked(csrfFetch).mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(2); expect(posts[1]).toEqual(posts[0]);
    expect(router.refresh).toHaveBeenCalledOnce();
  });
});
