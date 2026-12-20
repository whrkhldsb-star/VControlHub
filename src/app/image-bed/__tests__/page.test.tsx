import {
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ImageBedPageClient from "../image-bed-page-client";
import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { ToastProvider } from "@/components/toast-provider";
import type { ReactElement } from "react";
import { expectTouchTarget } from "@/test/ui-assertions";

/** Wrap in the real ToastProvider: page feedback now rides the global toast. */
function render(ui: ReactElement) {
  return renderWithI18n(<ToastProvider>{ui}</ToastProvider>);
}

vi.mock("next/image", () => ({
  default: ({
    alt: _alt,
    unoptimized: _unoptimized,
    fill: _fill,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { unoptimized?: boolean; fill?: boolean }) => (
    <picture data-testid="mock-next-image" {...props} />
  ),
}));

vi.mock("@/components/page-shell", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/page-shell")>(),
  PageShell: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  Card: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  EmptyState: ({ children, icon }: { children?: React.ReactNode; icon?: React.ReactNode }) => (
    <div data-testid="empty-state">
      {icon ? <div aria-hidden="true">{icon}</div> : null}
      <div>{children}</div>
    </div>
  ),
}));

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }));

describe("ImageBedPage", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/image-bed");
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/images/list"))
        return { images: [], total: 0, totalPages: 1 };
      if (url === "/api/storage/nodes?operation=read")
        return { nodes: [{ id: "node_1", name: "本机存储" }] };
      throw new Error(`unexpected request: ${url}`);
    });
  });

  it("says why the list could not be loaded, keeps saying it, and offers to try again", async () => {
    // One toast, "获取图片列表失败", the first time only: a second failure showed nothing at all.
    const user = userEvent.setup();
    let answer: "refuse" | "list" = "refuse";
    vi.mocked(api.get).mockImplementation(async (input) => {
      if (!String(input).startsWith("/api/images/list")) throw new Error(`unexpected request: ${String(input)}`);
      if (answer === "refuse") throw new Error("请求过于频繁，请稍后再试");
      return { images: [], total: 0, totalPages: 1 };
    });
    render(<ImageBedPageClient canWrite canDelete />);

    const notice = await screen.findByText("获取图片列表失败：请求过于频繁，请稍后再试");
    expect(notice).toBeInTheDocument();
    // Not "no images yet": nobody could read them.
    expect(screen.queryByTestId("empty-state")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(vi.mocked(api.get).mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(screen.getByText("获取图片列表失败：请求过于频繁，请稍后再试")).toBeInTheDocument();

    answer = "list";
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByText(/获取图片列表失败/)).not.toBeInTheDocument());
  });

  it("only exposes the cross-user scope control to authorized viewers", async () => {
    const { rerender } = render(<ImageBedPageClient canWrite canDelete canListAll={false} />);
    await screen.findByTestId("empty-state");
    expect(screen.queryByRole("button", { name: "切换仅自己/全部用户" })).not.toBeInTheDocument();
    rerender(<ImageBedPageClient canWrite canDelete canListAll />);
    const scope = screen.getByRole("button", { name: "切换仅自己/全部用户" });
    expect(scope).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(scope);
    expect(scope).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(vi.mocked(api.get).mock.calls.some(([url]) => String(url).includes("all=true"))).toBe(true));
  });

  it("loads local storage nodes through the supported API when opening cloud publish", async () => {
    const user = userEvent.setup();
    render(<ImageBedPageClient canWrite canDelete />);

    await screen.findByTestId("empty-state");
    expect(screen.getByText("暂无图片，上传第一张吧")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "图片外链" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "图片搜索" })).toHaveAttribute("placeholder", "搜索文件名 / 路径 / 相册");
    expect(screen.getAllByRole("link", { name: /图片工作区/ })[0]).toHaveAttribute("href", "/media?type=image");
    await user.click(screen.getByRole("button", { name: "发布已有图片" }));

    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith("/api/storage/nodes?operation=read"),
    );
    const options = await screen.findAllByRole("option", { name: "本机存储" });
    expect(options.some((option) => (option as HTMLOptionElement).value === "node_1")).toBe(
      true,
    );
  });

  it("surfaces storage node load failures instead of opening silently empty", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/images/list"))
        return { images: [], total: 0, totalPages: 1 };
      if (url === "/api/storage/nodes?operation=read")
        throw new Error("缺少权限");
      throw new Error(`unexpected request: ${url}`);
    });

    render(<ImageBedPageClient canWrite canDelete />);

    await screen.findByTestId("empty-state");
    expect(screen.getByText("暂无图片，上传第一张吧")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "发布已有图片" }));

    expect(await screen.findByText("缺少权限")).toBeInTheDocument();
  });

  it("shows image upload progress and per-file failures", async () => {
    vi.mocked(api.get).mockImplementation(async (url) => {
      if (url.startsWith("/api/images/list"))
        return { images: [], total: 0, totalPages: 1 };
      if (url === "/api/storage/nodes?operation=write") return { nodes: [] };
      throw new Error(`unexpected request: ${url}`);
    });
    vi.mocked(api.post).mockImplementation(async (url, body) => {
      if (url !== "/api/images/upload") throw new Error(`unexpected request: ${url}`);
      const formData = body as FormData;
      const file = formData.get("file") as File;
      if (file.name === "ok.png") {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (file.name === "bad.png") throw new Error("图片解码失败");
      return { id: `img_${file.name}` };
    });

    render(<ImageBedPageClient canWrite canDelete />);

    await screen.findByTestId("empty-state");
    expect(screen.getByText("暂无图片，上传第一张吧")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "从此设备上传" }));
    expect(screen.getByText("从此设备上传")).toBeInTheDocument();
    const input = document.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    fireEvent.change(input, {
      target: {
        files: [
          new File(["ok"], "ok.png", { type: "image/png" }),
          new File(["bad"], "bad.png", { type: "image/png" }),
        ],
      },
    });

    expect(
      await screen.findByRole("status", { name: "图片上传进度" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByRole("status", { name: "图片上传进度" }),
      ).toHaveTextContent("已完成 1/2 张"),
    );
    expect(
      screen.getByRole("status", { name: "图片上传进度" }),
    ).toHaveTextContent("成功 1 · 失败 1");
    expect(screen.getByText(/ok\.png/)).toHaveTextContent("上传完成");
    expect(screen.getByText(/bad\.png/)).toHaveTextContent(
      "失败：图片解码失败",
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "上传完成 1/2 张，1 张失败",
    );
  });

  it("offers the upload directory only with a linked storage node, and sends none without one", async () => {
    vi.mocked(api.get).mockImplementation(async (url) => {
      if (url.startsWith("/api/images/list")) return { images: [], total: 0, totalPages: 1 };
      if (url === "/api/storage/nodes?operation=write") return { nodes: [{ id: "node_1", name: "相册盘", driver: "LOCAL" }] };
      throw new Error(`unexpected request: ${url}`);
    });
    vi.mocked(api.post).mockResolvedValue({ id: "img_1" });
    render(<ImageBedPageClient canWrite canDelete />);
    await screen.findByTestId("empty-state");
    await userEvent.click(screen.getByRole("button", { name: "从此设备上传" }));

    expect(screen.queryByLabelText("目标路径")).toBeNull();
    expect(screen.getByText(/图片只保存到图床。选择存储节点后/)).toBeInTheDocument();
    const node = screen.getByLabelText("存储节点");
    await screen.findByRole("option", { name: "相册盘" });
    await userEvent.selectOptions(node, "node_1");
    await userEvent.type(screen.getByLabelText("目标路径"), "albums/2026");
    expect(screen.queryByText(/图片只保存到图床。选择存储节点后/)).toBeNull();

    // Back to the default: the directory typed for the copy is neither shown nor sent.
    await userEvent.selectOptions(node, "");
    expect(screen.queryByLabelText("目标路径")).toBeNull();
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(["ok"], "ok.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/images/upload", expect.any(FormData)));
    const sent = vi.mocked(api.post).mock.calls[0]![1] as FormData;
    expect([sent.get("storageNodeId"), sent.get("relativePath")]).toEqual([null, null]);
  });

  it("uses an in-app confirmation before deleting a single image", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(api.delete).mockResolvedValueOnce({});
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/images/list")) {
        return {
          images: [
            {
              id: "img_1",
              filename: "cat.png",
              mimeType: "image/png",
              sizeBytes: 1024,
              album: null,
              isPublic: true,
              createdAt: "2026-01-01T00:00:00.000Z",
              publicUrl: "/api/images/img_1/file",
            },
          ],
          total: 1,
          totalPages: 1,
        };
      }
      throw new Error(`unexpected request: ${url}`);
    });

    render(<ImageBedPageClient canWrite canDelete />);

    await screen.findByText("cat.png");
    await user.click(screen.getByTitle("删除图片"));

    const dialog = await screen.findByRole("dialog", { name: "确认删除图片" });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dialog).toHaveTextContent("cat.png");
    expect(api.delete).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(
      screen.queryByRole("dialog", { name: "确认删除图片" }),
    ).not.toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalled();

    await user.click(screen.getByTitle("删除图片"));
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "确认删除图片" }),
      ).getByRole("button", { name: "确认删除" }),
    );

    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/images/img_1"));
  });

  it("uses an in-app confirmation before batch deleting selected images", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(api.post).mockResolvedValueOnce({ deleted: 2 });
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/images/list")) {
        return {
          images: [
            {
              id: "img_1",
              filename: "cat.png",
              mimeType: "image/png",
              sizeBytes: 1024,
              album: null,
              isPublic: true,
              createdAt: "2026-01-01T00:00:00.000Z",
              publicUrl: "/api/images/img_1/file",
            },
            {
              id: "img_2",
              filename: "dog.png",
              mimeType: "image/png",
              sizeBytes: 2048,
              album: null,
              isPublic: true,
              createdAt: "2026-01-02T00:00:00.000Z",
              publicUrl: "/api/images/img_2/file",
            },
          ],
          total: 2,
          totalPages: 1,
        };
      }
      throw new Error(`unexpected request: ${url}`);
    });

    render(<ImageBedPageClient canWrite canDelete />);

    await screen.findByText("cat.png");
    await user.click(screen.getByRole("button", { name: "切换批量模式" }));
    await user.click(screen.getByText("全选"));
    await user.click(screen.getByRole("button", { name: "批量删除" }));

    const dialog = await screen.findByRole("dialog", {
      name: "确认批量删除图片",
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dialog).toHaveTextContent("2 张图片");

    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(api.post).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "批量删除" }));
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "确认批量删除图片" }),
      ).getByRole("button", { name: "确认删除" }),
    );

    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/images/batch", {
      action: "delete",
      ids: ["img_1", "img_2"],
    }));
  });

  // Mobile overflow guards: image grid, search input, batch bar must
  // expose mobile-friendly responsive structure (column counts, full-width
  // search, touch-target height). These assertions catch regressions where a
  // future edit reintroduces desktop-only widths or hover-only overlays.
  it("uses mobile-first responsive columns and full-width search input on the image grid", async () => {
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/images/list")) {
        return {
          images: [
            {
              id: "img_1",
              filename: "cat.png",
              mimeType: "image/png",
              sizeBytes: 1024,
              album: null,
              isPublic: true,
              createdAt: "2026-01-01T00:00:00.000Z",
              publicUrl: "/api/images/img_1/file",
            },
          ],
          total: 1,
          totalPages: 1,
        };
      }
      throw new Error(`unexpected request: ${url}`);
    });

    render(<ImageBedPageClient canWrite canDelete />);

    await screen.findByText("cat.png");
    const grid = document.querySelector('[data-testid="image-bed-grid"]') as HTMLElement;
    expect(grid).toBeTruthy();
    const gridClass = grid.className;
    expect(gridClass).toContain("grid-cols-1");
    expect(gridClass).toContain("sm:grid-cols-2");
    expect(gridClass).toContain("lg:grid-cols-3");
    expect(gridClass).toContain("xl:grid-cols-4");
    expect(gridClass).not.toContain("md:grid-cols-3");
    expect(gridClass).not.toContain("xl:grid-cols-5");

    const search = screen.getByRole("searchbox", { name: "图片搜索" });
    expect(search.className).toContain("ui-control"); // full width by default, sm:w-72 from sm up
  });

  it("keeps the image card action overlay visible to touch users and uses 44px touch targets", async () => {
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/images/list")) {
        return {
          images: [
            {
              id: "img_1",
              filename: "cat.png",
              mimeType: "image/png",
              sizeBytes: 1024,
              album: null,
              isPublic: true,
              createdAt: "2026-01-01T00:00:00.000Z",
              publicUrl: "/api/images/img_1/file",
            },
          ],
          total: 1,
          totalPages: 1,
        };
      }
      throw new Error(`unexpected request: ${url}`);
    });

    render(<ImageBedPageClient canWrite canDelete />);

    await screen.findByText("cat.png");
    const overlay = document.querySelector(
      '[data-testid="image-card-overlay"]',
    ) as HTMLElement;
    expect(overlay).toBeTruthy();
    // The overlay must NOT be hidden by default on touch — a bare `opacity-0`
    // token (without a `md:` prefix) would leave mobile users without actions.
    const tokens = overlay.className.split(/\s+/);
    expect(tokens).not.toContain("opacity-0");
    // And it must toggle back to hover-only at md+ so the desktop visual stays
    // the same as before.
    expect(tokens).toContain("md:opacity-0");
    expect(tokens).toContain("md:group-hover:opacity-100");

    const overlayButtons = overlay.querySelectorAll("button");
    expect(overlayButtons.length).toBeGreaterThan(0);
    for (const btn of Array.from(overlayButtons)) {
      expectTouchTarget(btn);
    }
  });

  it("makes the batch operations bar touch-friendly and mobile-sticky", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/images/list")) {
        return {
          images: [
            {
              id: "img_1",
              filename: "cat.png",
              mimeType: "image/png",
              sizeBytes: 1024,
              album: null,
              isPublic: true,
              createdAt: "2026-01-01T00:00:00.000Z",
              publicUrl: "/api/images/img_1/file",
            },
          ],
          total: 1,
          totalPages: 1,
        };
      }
      throw new Error(`unexpected request: ${url}`);
    });

    render(<ImageBedPageClient canWrite canDelete />);

    await screen.findByText("cat.png");
    await user.click(screen.getByRole("button", { name: "切换批量模式" }));

    const bar = screen.getByRole("region", { name: "批量操作栏" });
    // The shared action bar (wraps its buttons); sticky above the mobile
    // bottom nav (~64px tall) on small screens.
    expect(bar).toHaveAttribute("data-action-bar");
    expect(bar.className).toMatch(/sticky/);
    expect(bar.className).toMatch(/bottom-16/);

    const barButtons = Array.from(bar.querySelectorAll("button"));
    expect(barButtons.length).toBeGreaterThan(0);
    for (const btn of barButtons) {
      expectTouchTarget(btn);
    }
  });

  it("opens the in-page preview with the streamed file URL for private images", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/images/list")) {
        return {
          images: [
            {
              id: "img_private",
              filename: "private-cat.png",
              mimeType: "image/png",
              sizeBytes: 4096,
              album: "pets",
              isPublic: false,
              createdAt: "2026-01-01T00:00:00.000Z",
              publicUrl: "/api/images/img_private/file",
              storageNodeId: "node_1",
              relativePath: "image-bed/2026/private-cat.png",
              storageNode: {
                id: "node_1",
                name: "本机图片库",
                driver: "LOCAL",
                server: { name: "主节点" },
              },
            },
          ],
          total: 1,
          totalPages: 1,
        };
      }
      throw new Error(`unexpected request: ${url}`);
    });

    render(<ImageBedPageClient canWrite canDelete />);

    await screen.findByText("private-cat.png");
    expect(screen.getByText("来源： 本机图片库 · 主节点 / image-bed/2026/private-cat.png")).toBeInTheDocument();
    expect(screen.getByText("私有")).toBeInTheDocument();
    const images = screen.getAllByTestId("mock-next-image");
    // The grid asks for the thumbnail variant; the preview below opens the original.
    expect(images[0]).toHaveAttribute("src", "/api/images/img_private/file?thumb=1");

    await user.click(images[0]!);

    expect(await screen.findByText("4.0 KB · image/png")).toBeInTheDocument();
    expect(screen.getAllByTestId("mock-next-image")[1]).toHaveAttribute(
      "src",
      "/api/images/img_private/file",
    );
  });

  it("turns each thumbnail into a single checkbox toggle in batch mode without opening preview, and restores preview on exit", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/images/list")) {
        return {
          images: [{
            id: "img_1",
            filename: "cat.png",
            mimeType: "image/png",
            sizeBytes: 1024,
            album: null,
            isPublic: true,
            createdAt: "2026-01-01T00:00:00.000Z",
            publicUrl: "/api/images/img_1/file",
          }],
          total: 1,
          totalPages: 1,
        };
      }
      throw new Error(`unexpected request: ${url}`);
    });

    render(<ImageBedPageClient canWrite canDelete />);
    await screen.findByText("cat.png");

    const batchBtn = screen.getByRole("button", { name: "切换批量模式" });
    await user.click(batchBtn);

    const toggle = screen.getByRole("checkbox", { name: /cat\.png/ });
    expectTouchTarget(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(document.querySelector('[data-testid="image-card-overlay"]')).toBeNull();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText("1.0 KB · image/png")).not.toBeInTheDocument();

    await user.click(batchBtn);
    expect(screen.queryByRole("checkbox", { name: /cat\.png/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "cat.png" })).toBeInTheDocument();
  });
});
