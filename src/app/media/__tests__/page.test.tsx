import { screen } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: () => undefined,
  })),
}));

vi.mock("@/lib/auth/require-session", () => ({
  requireSession: vi.fn().mockResolvedValue({
    userId: "u1",
    username: "admin",
    roles: ["admin"],
    permissions: ["storage:read", "media:manage"],
    mustChangePassword: false,
  }),
}));

vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn((_session, permission: string) => ["storage:read", "storage:write", "media:manage", "image:write"].includes(permission)),
}));

const listMediaItemsMock = vi.fn();
const listMediaTagsMock = vi.fn();
const listMediaTypeCountsMock = vi.fn();
const countMediaItemsMock = vi.fn();

vi.mock("@/lib/media/service", () => ({
  listMediaPage: async (filters: { page: number; pageSize: number }) => ({
    media: await listMediaItemsMock(filters), total: await countMediaItemsMock(filters), page: filters.page, pageSize: filters.pageSize,
  }),
  listMediaTags: (...args: unknown[]) => listMediaTagsMock(...args),
  listMediaTypeCounts: (...args: unknown[]) => listMediaTypeCountsMock(...args),
  countMediaItems: (...args: unknown[]) => countMediaItemsMock(...args),
  MEDIA_PAGE_SIZE: 100,
}));

vi.mock("../media-image-upload-panel", () => ({
  MediaImageUploadPanel: () => <div>图片批量上传面板</div>,
}));

vi.mock("../media-scan-button", () => ({
  MediaScanButton: () => <button type="button">扫描媒体索引</button>,
}));

vi.mock("../media-item-card", () => ({
  MediaItemCard: ({ item }: { item: { name: string } }) => <article>{item.name}</article>,
}));

import MediaPage from "../page";

const mediaItem = {
  id: "media-1",
  name: "movie.mp4",
  mediaType: "video",
  relativePath: "movies/movie.mp4",
  size: BigInt(1024),
  favorite: false,
  tags: ["demo"],
  mimeType: "video/mp4",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-02T00:00:00Z"),
  storageNode: { id: "node-1", name: "媒体节点", basePath: "/srv/media", driver: "LOCAL", directAccessMode: "PROXY", publicBaseUrl: null, serverId: null, server: null },
};

describe("MediaPage", () => {
  beforeEach(() => {
    listMediaItemsMock.mockReset();
    listMediaTagsMock.mockReset();
    listMediaTypeCountsMock.mockReset();
    listMediaItemsMock.mockResolvedValue([mediaItem]);
    listMediaTagsMock.mockResolvedValue([{ tag: "demo", count: 1 }]);
    listMediaTypeCountsMock.mockResolvedValue({ image: 12, video: 3, audio: 2 });
    countMediaItemsMock.mockReset();
    countMediaItemsMock.mockImplementation(async (filters: { favorite?: boolean }) => (filters.favorite ? 0 : 1));
  });

  it("pages through every matching item and counts favourites in the database, not in the loaded page", async () => {
    countMediaItemsMock.mockImplementation(async (filters: { favorite?: boolean }) => (filters.favorite ? 37 : 5000));
    render(await MediaPage({ searchParams: Promise.resolve({ type: "image", q: "cat", page: "3" }) }));

    expect(listMediaItemsMock).toHaveBeenCalledWith(expect.objectContaining({ mediaType: "image", q: "cat", page: 3, pageSize: 24 }));
    expect(screen.getByText("当前视图 5000 项")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /收藏 37/ })).toBeInTheDocument();
    expect(screen.getAllByText("显示 49–72，共 5000 条")).toHaveLength(2);
    for (const link of screen.getAllByRole("link", { name: "上一页" })) expect(link).toHaveAttribute("href", "/media?type=image&q=cat&page=2");
    for (const link of screen.getAllByRole("link", { name: "下一页" })) expect(link).toHaveAttribute("href", "/media?type=image&q=cat&page=4");
  });

  it("opens with a parameter given twice instead of the error screen", async () => {
    // The router hands ?q=cat&q=dog over as a list, and the page called .trim() on it.
    listMediaItemsMock.mockResolvedValue([]);
    const twice = { q: ["cat", "dog"], tag: ["a", "b"], type: ["image", "video"], page: ["2", "3"] } as unknown as { q: string };
    render(await MediaPage({ searchParams: Promise.resolve(twice) }));
    expect(listMediaItemsMock).toHaveBeenCalledWith(expect.objectContaining({ q: "cat", tag: "a", mediaType: "image" }));
  });

  it("renders a first-class media workspace with visual type cards and global counts", async () => {
    render(await MediaPage({ searchParams: Promise.resolve({ type: "video", q: "demo" }) }));

    expect(screen.getByRole("heading", { name: "媒体库" })).toBeInTheDocument();
    expect(screen.getByText("当前工作区")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "视频库" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /全部\s*17 项媒体/ })).toHaveAttribute("href", "/media?q=demo");
    expect(screen.getByRole("link", { name: /图片\s*12\s*上传 \/ 发布外链/ })).toHaveAttribute("href", "/media?type=image&q=demo");
    expect(screen.getByRole("link", { name: /视频\s*3\s*播放 \/ 下载\s*×/ })).toHaveAttribute("href", "/media?q=demo");
    expect(screen.getByRole("link", { name: /音频\s*2\s*播放 \/ 收藏/ })).toHaveAttribute("href", "/media?type=audio&q=demo");
    expect(screen.getByText("当前视图 1 项")).toBeInTheDocument();
    const searchInput = screen.getByRole("searchbox", { name: "搜索媒体" });
    expect(searchInput).toHaveAttribute("name", "q");
    expect(searchInput).toHaveValue("demo");
    expect(listMediaItemsMock).toHaveBeenCalledWith(expect.objectContaining({ mediaType: "video", q: "demo" }));
    expect(listMediaTypeCountsMock).toHaveBeenCalledWith(expect.objectContaining({ q: "demo", favorite: undefined, tag: undefined }));
  });

  it("hides batch uploads from image publishers without write access to storage", async () => {
    const { sessionHasPermission } = await import("@/lib/auth/authorization");
    await vi.mocked(sessionHasPermission).withImplementation((_, permission) => permission !== "storage:write", async () => {
      render(await MediaPage({ searchParams: Promise.resolve({ type: "image" }) }));
      expect(screen.queryByText("图片批量上传面板")).toBeNull();
    });
  });

  it.each([
    ["an uploader who may publish links", ["storage:read", "storage:write", "media:manage", "image:write"], "上传 / 发布外链", "上传、扫描、整理图片，并把已入库图片发布成可复制的外链。"],
    ["a media organiser without image rights", ["storage:read", "storage:write", "media:manage"], "扫描和整理图片", "扫描存储中的图片入库，并为它们收藏、打标签。"],
    ["a reader", ["storage:read"], "查看图片", "查看、预览和下载已入库的图片。"],
  ])("[U5-24] describes images to %s by what the account may do", async (_who, granted, card, workspace) => {
    const { sessionHasPermission } = await import("@/lib/auth/authorization");
    await vi.mocked(sessionHasPermission).withImplementation((_, permission) => granted.includes(permission), async () => {
      render(await MediaPage({ searchParams: Promise.resolve({ type: "image" }) }));
      expect(screen.getByRole("link", { name: new RegExp(`图片\\s*12\\s*${card.replace("/", "\\/")}`) })).toBeInTheDocument();
      expect(screen.getByText(workspace)).toBeInTheDocument();
      if (!granted.includes("image:write")) expect(screen.queryByText(/外链/)).toBeNull();
    });
  });

  it("shows the image publishing workflow only in image mode", async () => {
    render(await MediaPage({ searchParams: Promise.resolve({ type: "image" }) }));

    expect(screen.getByText("图片发布工作流")).toBeInTheDocument();
    expect(screen.getByText("图片批量上传面板")).toBeInTheDocument();
    expect(document.querySelector('a[href="/image-bed"]')).toBeNull();
  });
});
