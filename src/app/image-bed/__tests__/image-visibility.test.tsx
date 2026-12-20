import { screen, within } from "@testing-library/react";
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
  vi.clearAllMocks();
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
