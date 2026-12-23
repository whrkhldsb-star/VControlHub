import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { MediaItemCard, type MediaItem } from "../media-item-card";
import { api } from "@/lib/http/api-client";

vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn(), patch: vi.fn() } }));

const item: MediaItem = {
  id: "m_1",
  name: "movie.mp4",
  relativePath: "movies/2026/movie.mp4",
  mediaType: "video",
  mimeType: "video/mp4",
  size: 2048,
  favorite: false,
  tags: ["demo"],
  storageNode: {
    id: "node_sftp",
    name: "远端存储",
    basePath: "/srv/media",
    driver: "SFTP",
    directAccessMode: "managed-download",
    publicBaseUrl: null,
    server: { name: "VPS-1" },
  },
};

const openActions = () => userEvent.click(screen.getByRole("button", { name: /更多操作/ }));
async function editTags() {
  await openActions();
  await userEvent.click(screen.getByRole("menuitem", { name: "编辑标签" }));
}

describe("MediaItemCard", () => {
  it("renders a video cover from the media stream endpoint", () => {
    render(<MediaItemCard item={item} canManage />);

    const cover = screen.getByRole("link", { name: /movie\.mp4 视频预览/ });
    expect(cover).toHaveAttribute("href", "/media/m_1?from=%2Fmedia");
    // Video covers intentionally render the icon fallback instead of an
    // <img src=/api/media/:id/stream#t=…> poster — N concurrent stream opens
    // per grid page were a resource leak (thumbnail API is image-only).
    expect(cover.querySelector('img')).toBeNull();
    expect(cover.querySelector("svg")).toBeInTheDocument();
    expect(within(cover).getByText("视频")).toBeInTheDocument();
  });

  it("[P3-17] shows the picture icon when the thumbnail cannot be made", () => {
    render(<MediaItemCard item={{ ...item, id: "img_2", mediaType: "image", mimeType: "image/png", name: "fake.png", relativePath: "images/fake.png" }} canManage={false} />);
    fireEvent.error(screen.getByRole("img", { name: "fake.png 缩略图" }));
    const cover = screen.getByRole("link", { name: /fake\.png 图片预览/ });
    expect(cover.querySelector("img")).toBeNull();
    expect(cover.querySelector("svg")).toBeInTheDocument();
  });

  it("renders image thumbnails and audio icon covers with one visual style", () => {
    render(
      <>
        <MediaItemCard item={{ ...item, id: "img_1", mediaType: "image", mimeType: "image/png", name: "photo.png", relativePath: "images/photo.png" }} canPublish canManage={false} />
        <MediaItemCard item={{ ...item, id: "aud_1", mediaType: "audio", mimeType: "audio/mpeg", name: "song.mp3", relativePath: "audio/song.mp3" }} canManage />
      </>,
    );

    expect(new URL((screen.getByRole("img", { name: "photo.png 缩略图" }) as HTMLImageElement).src).pathname).toBe("/api/media/img_1/thumbnail");
    expect(within(screen.getByRole("link", { name: /song\.mp3 音频预览/ })).getByText("音频")).toBeInTheDocument();
  });

  it("opens media-owned player while keeping download and source-file actions", async () => {
    render(<MediaItemCard item={item} canManage />);

    await openActions();
    const preview = screen.getByRole("menuitem", { name: /预览\/播放/ });
    expect(preview).toHaveAttribute("href", "/media/m_1?from=%2Fmedia");

    const download = screen.getByRole("menuitem", { name: /下载/ });
    expect(download).toHaveAttribute(
      "href",
      "/api/storage/sftp-download?nodeId=node_sftp&path=movies%2F2026%2Fmovie.mp4&download=1",
    );

    const source = screen.getByRole("menuitem", { name: /源文件/ });
    expect(source).toHaveAttribute(
      "href",
      "/files?path=movies%2F2026&nodeId=node_sftp&q=movie.mp4",
    );
  });

  it("draws its kind, folder and storage with icons, not emoji", () => {
    const { container } = render(<MediaItemCard item={{ ...item, favorite: true }} canManage={false} />);
    expect(container.textContent).not.toMatch(/[\u{1F300}-\u{1FAFF}\u2B50]/u);
    expect(screen.getByText("movies/2026/movie.mp4")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "已收藏" })).toBeInTheDocument();
  });

  it("returns to and navigates within the list it was opened from", async () => {
    render(<MediaItemCard item={item} canManage listHref="/media?type=video&q=demo&page=3" />);
    await openActions();
    expect(screen.getByRole("menuitem", { name: /预览\/播放/ })).toHaveAttribute("href", "/media/m_1?from=%2Fmedia%3Ftype%3Dvideo%26q%3Ddemo%26page%3D3");
  });

  it("offers publishing to a read-only user with the publish grant, without tag management", async () => {
    render(<MediaItemCard item={{ ...item, mediaType: "image", mimeType: "image/png", name: "photo.png", relativePath: "images/photo.png" }} canManage={false} canPublish />);

    await openActions();
    expect(screen.getByRole("menuitem", { name: /图床外链/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "编辑标签" })).toBeNull();
  });

  it("says the published link is copied only when it was", async () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const execCommand = (document as { execCommand?: unknown }).execCommand;
    const image = { ...item, mediaType: "image" as const, mimeType: "image/png", name: "photo.png", relativePath: "images/photo.png" };
    vi.mocked(api.post).mockResolvedValue({ publicUrl: "/i/abc.png", image: { isPublic: true } });
    try {
      // A page with no way to copy (plain HTTP in a browser that refuses the old command as well).
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      (document as { execCommand?: unknown }).execCommand = () => false;
      const first = render(<MediaItemCard item={image} canManage={false} canPublish />);
      await openActions();
      await userEvent.click(screen.getByRole("menuitem", { name: /图床外链/ }));
      expect(api.post).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "公开并获取链接" }));
      expect(api.post).toHaveBeenCalledWith("/api/images/publish-from-storage", expect.objectContaining({ makePublic: true }));
      expect(await screen.findByText(/外链已生成/)).toHaveTextContent(`外链已生成:${window.location.origin}/i/abc.png`);
      first.unmount();

      const writeText = vi.fn(async () => undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      render(<MediaItemCard item={image} canManage={false} canPublish />);
      await openActions();
      await userEvent.click(screen.getByRole("menuitem", { name: /图床外链/ }));
      await userEvent.click(screen.getByRole("button", { name: "公开并获取链接" }));
      expect(await screen.findByText(/外链已生成并复制/)).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/i/abc.png`);
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else delete (navigator as { clipboard?: unknown }).clipboard;
      (document as { execCommand?: unknown }).execCommand = execCommand;
    }
  });

  it("shows a visible error when favorite updates fail", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("保存收藏失败"));

    render(<MediaItemCard item={item} canManage />);

    await user.click(screen.getByRole("button", { name: "收藏" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("保存收藏失败");
  });

  // The Enter that picks a candidate of an input method is text, not a command: it saved the tag half typed.
  it("does not add a tag while an input method is still composing it", async () => {
    vi.mocked(api.patch).mockReset();
    vi.mocked(api.patch).mockResolvedValue({});
    render(<MediaItemCard item={{ ...item, tags: [] }} canManage />);
    await editTags();
    await userEvent.click(screen.getByText("添加标签"));
    const input = screen.getByRole("textbox", { name: "新标签名" });
    await userEvent.type(input, "gong");

    const composing = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(composing, "isComposing", { value: true });
    act(() => { input.dispatchEvent(composing); });
    expect(api.patch).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "新标签名" })).toHaveValue("gong");

    await userEvent.type(input, "{Enter}");
    expect(api.patch).toHaveBeenCalledWith("/api/media/m_1", { tags: ["gong"] });
  });

  it("sends one card's saves in click order and a stale failure does not undo a newer change", async () => {
    // Two PATCHes in flight could land in either order, and the older one's
    // failure rolled the tags back over the newer, saved change.
    const pending: Array<{ body: unknown; settle: (ok: boolean) => void }> = [];
    vi.mocked(api.patch).mockImplementation((_url, body) => new Promise((resolve, reject) => {
      pending.push({ body, settle: (ok) => (ok ? resolve({}) : reject(new Error("HTTP 500"))) });
    }));
    render(<MediaItemCard item={{ ...item, tags: ["alpha"] }} canManage />);
    await editTags();

    // The control names the tag it removes (it was "删除" for every tag).
    await userEvent.click(screen.getByRole("button", { name: "移除标签 #alpha" }));
    await userEvent.click(screen.getByText("添加标签"));
    await userEvent.type(screen.getByRole("textbox"), "beta{Enter}");
    // The second save waits for the first.
    expect(pending.map((call) => call.body)).toEqual([{ tags: [] }]);

    await act(async () => pending[0]!.settle(false));
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.body).toEqual({ tags: ["beta"] });
    await act(async () => pending[1]!.settle(true));

    expect(screen.getByText("#beta")).toBeInTheDocument();
    expect(screen.queryByText("#alpha")).not.toBeInTheDocument();
  });
});

