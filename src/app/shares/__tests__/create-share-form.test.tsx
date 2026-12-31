import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { t } from "@/lib/i18n/translations";
import { CreateShareForm } from "../create-share-form";

const refresh = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));
vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() } }));
vi.mock("@/lib/i18n/use-locale", () => ({
  useI18n: () => ({ locale: "zh", t: (key: string, vars?: Record<string, string | number>) => t(key, "zh", vars) }),
}));

const postMock = vi.mocked(api.post);

describe("CreateShareForm", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    refresh.mockReset();
    postMock.mockReset().mockResolvedValue({ token: "public-token" });
  });

  async function createFirstShare() {
    const user = userEvent.setup();
    render(<CreateShareForm nodes={[{ id: "node_1", name: "Local" }]} />);
    await user.click(screen.getByRole("button", { name: "高级创建分享链接" }));
    const path = screen.getByLabelText("访问路径");
    const create = screen.getByRole("button", { name: "创建" });
    await user.type(path, "first.pdf");
    await user.click(create);
    await screen.findByText(/\/share\/public-token/);
    return { user, path, create };
  }

  it("keeps the previous one-time link available when validation or the next request fails", async () => {
    const { user, path, create } = await createFirstShare();
    await user.type(path, "second.pdf");
    const limit = screen.getByLabelText("最大下载次数（空=不限）");
    await user.type(limit, "0");
    await user.click(create);
    expect(postMock).toHaveBeenCalledOnce();
    expect(screen.getByText(/\/share\/public-token/)).toBeInTheDocument();
    await user.clear(limit);
    postMock.mockRejectedValueOnce(new Error("second failed"));
    await user.click(create);
    expect(await screen.findByText("second failed")).toBeInTheDocument();
    expect(screen.getByText("first.pdf")).toBeInTheDocument();
    const write = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(screen.getByRole("button", { name: "复制链接" }));
    expect(write).toHaveBeenCalledWith(expect.stringContaining("/share/public-token"));
    expect(path).toHaveValue("second.pdf");
  });

  it("retains a receipt across an empty response and never shows an undefined URL", async () => {
    const { user, path, create } = await createFirstShare();
    postMock.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ token: "retried" });
    await user.type(path, "lost.pdf");
    await user.click(create);
    expect(await screen.findByRole("link", { name: "核对本次分享" })).toBeVisible();
    expect(screen.queryByText(/\/share\/undefined/)).toBeNull();
    await user.click(create);
    expect(await screen.findByText(/\/share\/retried/)).toBeVisible();
    expect(postMock.mock.calls[1]![1]).toEqual(postMock.mock.calls[2]![1]);
    expect(screen.queryByRole("link", { name: "核对本次分享" })).toBeNull();
  });

  it("does not report the previous link's late copy as a success for its replacement", async () => {
    const { user, path, create } = await createFirstShare();
    const writing = Promise.withResolvers<void>();
    vi.spyOn(navigator.clipboard, "writeText").mockReturnValueOnce(writing.promise);
    await user.click(screen.getByRole("button", { name: "复制链接" }));
    postMock.mockResolvedValueOnce({ token: "second-token" });
    await user.type(path, "second.pdf");
    await user.click(create);
    await screen.findByText(/\/share\/second-token/);
    await act(async () => writing.resolve());
    expect(screen.getByRole("button", { name: "复制链接" })).toBeInTheDocument();
    expect(screen.queryByText(/\/share\/public-token/)).not.toBeInTheDocument();
  });

  it("starts a fresh feedback timer for each created link", async () => {
    const { path, create } = await createFirstShare();
    vi.useFakeTimers();
    try {
      const copy = async () => {
        await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制链接" })); });
        expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();
      };
      await copy();
      act(() => { vi.advanceTimersByTime(1000); });
      postMock.mockResolvedValueOnce({ token: "second-token" });
      fireEvent.change(path, { target: { value: "second.pdf" } });
      await act(async () => { fireEvent.click(create); });
      expect(screen.getByText(/\/share\/second-token/)).toBeInTheDocument();
      await copy();
      act(() => { vi.advanceTimersByTime(1000); });
      expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(1000); });
      expect(screen.getByRole("button", { name: "复制链接" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("submits the maximum download count for downloadable shares", async () => {
    const user = userEvent.setup();
    render(<CreateShareForm nodes={[{ id: "node_1", name: "Local" }]} />);

    await user.click(screen.getByRole("button", { name: "高级创建分享链接" }));
    await user.type(screen.getByLabelText("访问路径"), "docs/report.pdf");
    await user.selectOptions(screen.getByLabelText("分享类型"), "FILE");
    const field = screen.getByLabelText("最大下载次数（空=不限）");
    expect(field).toHaveValue("");
    await user.type(field, "0");
    await user.click(screen.getByRole("button", { name: "创建" }));
    expect(postMock).not.toHaveBeenCalled();
    await user.clear(field);
    await user.type(field, "3");
    await user.click(screen.getByRole("button", { name: "创建" }));

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock.mock.calls[0]?.[1]).toMatchObject({
      storageNodeId: "node_1",
      path: "docs/report.pdf",
      entryType: "FILE",
      permissionLevel: "download",
      maxDownloads: 3,
      // As in the file picker: a day, unless another life is chosen.
      expiresInHours: 24,
    });
  });

  it("removes download-only controls when switching to metadata-only mode", async () => {
    const user = userEvent.setup();
    render(<CreateShareForm nodes={[{ id: "node_1", name: "Local" }]} />);

    await user.click(screen.getByRole("button", { name: "高级创建分享链接" }));
    await user.type(screen.getByLabelText("最大下载次数（空=不限）"), "2");
    await user.type(screen.getByLabelText("访问密码（可选）"), "secret");
    await user.selectOptions(screen.getByLabelText("权限级别"), "preview");

    expect(screen.queryByLabelText("最大下载次数（空=不限）")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("访问密码（可选）")).not.toBeInTheDocument();
    expect(screen.getByText(/仅查看模式可在浏览器中查看图片、视频、音频、PDF 和文本文件/)).toBeInTheDocument();
  });

  it("keeps a path typed while the previous share was being created", async () => {
    // The success cleared every field, including the next path being typed.
    const user = userEvent.setup();
    let answer!: (value: unknown) => void;
    postMock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    render(<CreateShareForm nodes={[{ id: "node_1", name: "Local" }]} />);
    await user.click(screen.getByRole("button", { name: "高级创建分享链接" }));
    const path = screen.getByLabelText("访问路径");
    await user.type(path, "docs/first.pdf");
    await user.click(screen.getByRole("button", { name: "创建" }));
    await user.clear(path);
    await user.type(path, "docs/next.pdf");
    await act(async () => answer({ token: "public-token" }));
    expect(path).toHaveValue("docs/next.pdf");
  });
});

