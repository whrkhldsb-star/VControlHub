import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import ImageBedPage from "../image-bed-page-client";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

const images = ["private", "public"].map(id => ({
  id, filename: id + ".png", isPublic: id === "public", publicUrl: "/api/images/" + id + "/file",
  createdAt: "2026-01-01T00:00:00Z", mimeType: "image/png", sizeBytes: 12, album: null,
}));

beforeEach(() => {
  window.history.replaceState({}, "", "/image-bed");
  vi.resetAllMocks();
  vi.mocked(api.get).mockResolvedValue({ images, total: 2 });
  vi.mocked(api.post).mockResolvedValue({ updated: 1 });
});

async function selectBoth() {
  const user = userEvent.setup();
  renderWithI18n(<ImageBedPage canWrite canDelete />);
  await screen.findByText("private.png");
  await user.click(screen.getByRole("button", { name: "切换批量模式" }));
  await user.click(screen.getByRole("button", { name: "全选" }));
  return user;
}

it("keeps old thumbnails visible but unselectable during a search, then operates only on its matches", async () => {
  const user = await selectBoth();
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(api.get).mockReturnValueOnce(pending.promise);
  const search = screen.getByRole("searchbox", { name: "图片搜索" });
  fireEvent.change(search, { target: { value: "match" } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(screen.getByText("已选 0 张")).toBeInTheDocument();
  const old = screen.getByRole("checkbox", { name: /private.png/ });
  expect(old).toBeVisible();
  expect(old).toBeDisabled();
  expect(screen.getByRole("button", { name: "全选" })).toBeDisabled();
  await user.click(old);
  await user.click(screen.getByRole("button", { name: "全选" }));
  const match = { ...images[0], id: "match", filename: "match.png" };
  await act(async () => pending.resolve({ images: [match], page: 1, total: 1 }));
  expect(screen.getByText("已选 0 张")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "批量删除" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "全选" }));
  await user.click(screen.getByRole("button", { name: "批量删除" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认删除" }));
  expect(api.post).toHaveBeenCalledExactlyOnceWith("/api/images/batch", { action: "delete", ids: ["match"] });
});

it("drops a previous scope's images and selection if the new scope fails to load", async () => {
  const user = userEvent.setup();
  renderWithI18n(<ImageBedPage canWrite canDelete canListAll />);
  await screen.findByText("private.png");
  await user.click(screen.getByRole("button", { name: "切换批量模式" }));
  await user.click(screen.getByRole("button", { name: "全选" }));
  vi.mocked(api.get).mockRejectedValueOnce(new Error("scope unavailable"));
  await user.click(screen.getByRole("button", { name: "切换仅自己/全部用户" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("scope unavailable");
  expect(screen.queryByText("private.png")).not.toBeInTheDocument();
  expect(screen.getByText("图片总数").closest("article")).toHaveTextContent("—");
  expect(screen.getByText("已选 0 张")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "全选" })).toBeDisabled();
});

it("retains only selected rows still visible on the refreshed page", async () => {
  const user = await selectBoth();
  const newImage = { ...images[0], id: "other", filename: "other.png" };
  vi.mocked(api.get).mockResolvedValueOnce({ images: [newImage, images[1]], total: 2, page: 1 });
  await user.click(screen.getByRole("button", { name: "搜索" }));
  expect(await screen.findByRole("checkbox", { name: /other.png/ })).toHaveAttribute("aria-checked", "false");
  expect(screen.getByRole("checkbox", { name: /public.png/ })).toHaveAttribute("aria-checked", "true");
  expect(screen.getByText("已选 1 张")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "设为私有" }));
  expect(api.post).toHaveBeenCalledExactlyOnceWith("/api/images/batch", { action: "setPrivate", ids: ["public"] });
});

it("retries the requested page after navigation failed", async () => {
  const user = userEvent.setup();
  vi.mocked(api.get)
    .mockResolvedValueOnce({ images, page: 1, total: 31 })
    .mockRejectedValueOnce(new Error("page unavailable"))
    .mockResolvedValueOnce({ images: [{ ...images[0], id: "last", filename: "last.png" }], page: 2, total: 31 });
  renderWithI18n(<ImageBedPage canWrite canDelete canUpload={false} />);
  await user.click(await screen.findByRole("button", { name: "下一页" }));
  await user.click(await screen.findByRole("button", { name: "重试" }));
  expect(await screen.findByText("last.png")).toBeInTheDocument();
  expect(vi.mocked(api.get).mock.calls.map(([url]) => new URL(url, window.location.href).searchParams.get("page"))).toEqual(["1", "2", "2"]);
});

it("ignores a superseded page response after a new search changes the pictures and totals", async () => {
  const user = userEvent.setup();
  const pageTwo = Promise.withResolvers<unknown>();
  vi.mocked(api.get)
    .mockResolvedValueOnce({ images, page: 1, total: 61 })
    .mockReturnValueOnce(pageTwo.promise)
    .mockResolvedValueOnce({ images: [images[0]], page: 1, total: 1 });
  renderWithI18n(<ImageBedPage canWrite canDelete canUpload={false} />);
  await user.click(await screen.findByRole("button", { name: "下一页" }));
  const total = within(screen.getByText("图片总数").closest("article")!);
  expect(total.getByText("—")).toBeInTheDocument();
  const search = screen.getByRole("searchbox", { name: "图片搜索" });
  fireEvent.change(search, { target: { value: "private" } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(await total.findByText("1")).toBeInTheDocument();
  expect(vi.mocked(api.get).mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => pageTwo.resolve({ images: [images[1]], page: 2, total: 61 }));
  expect(total.getByText("1")).toBeInTheDocument();
  expect(screen.queryByText("public.png")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "private.png" })).toBeEnabled();
});

it("names only the private images before publishing a mixed selection and sends only confirmed ids", async () => {
  const user = await selectBoth();
  await user.click(screen.getByRole("button", { name: "设为公开" }));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText(/公开 1 张私有图片/)).toBeInTheDocument();
  expect(dialog.getByText("private.png")).toBeInTheDocument();
  expect(dialog.queryByText("public.png")).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
  await user.click(dialog.getByRole("button", { name: "确认公开" }));
  expect(api.post).toHaveBeenCalledWith("/api/images/batch", { action: "setPublic", ids: ["private"] });
  expect(await screen.findByText("已将 1 张图片设为公开")).toBeInTheDocument();
});

it("can cancel publication and then make a mixed batch private", async () => {
  const user = await selectBoth();
  await user.click(screen.getByRole("button", { name: "设为公开" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
  expect(api.post).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "设为私有" }));
  expect(api.post).toHaveBeenCalledWith("/api/images/batch", { action: "setPrivate", ids: ["private", "public"] });
  expect(await screen.findByText("已将 1 张图片设为私有")).toBeInTheDocument();
});

it("only offers external formats for public images and confirms publication before copying", async () => {
  const user = userEvent.setup();
  renderWithI18n(<ImageBedPage canWrite canDelete />);
  await screen.findByText("private.png");
  const links = screen.getAllByRole("button", { name: "复制外链" });
  expect(links[0]).toBeDisabled();
  expect(links[1]).toBeEnabled();
  expect(screen.getAllByRole("button", { name: /复制 Markdown|复制 HTML/ })).toHaveLength(2);
  await user.click(screen.getByRole("button", { name: "公开并复制" }));
  expect(api.post).not.toHaveBeenCalled();
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "公开并复制" }));
  expect(api.post).toHaveBeenCalledWith("/api/images/batch", { action: "setPublic", ids: ["private"] });
  expect(await navigator.clipboard.readText()).toBe(window.location.origin + "/api/images/private/file");
});

it("keeps the clipboard intact when publication cannot change the image", async () => {
  const user = userEvent.setup();
  vi.mocked(api.post).mockResolvedValue({ updated: 0 });
  renderWithI18n(<ImageBedPage canWrite canDelete />);
  await user.click(await screen.findByRole("button", { name: "公开并复制" }));
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "公开并复制" }));
  expect(await navigator.clipboard.readText()).toBe("");
});

it("explains private access in read-only previews without offering publication", async () => {
  const user = userEvent.setup();
  renderWithI18n(<ImageBedPage canWrite={false} canDelete={false} />);
  await user.click(await screen.findByRole("button", { name: "private.png" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText("私有图片无法通过外链访问")).toBeInTheDocument();
  expect(dialog.getByRole("button", { name: "复制外链" })).toBeDisabled();
  expect(dialog.queryByText("公开并复制")).toBeNull();
  expect(dialog.queryByText("Markdown")).toBeNull();
});
