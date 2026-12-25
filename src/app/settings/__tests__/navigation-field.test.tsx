import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { OPTIONAL_NAV_PAGES } from "@/lib/settings/navigation";
import { SettingsClient } from "../settings-client";

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/lib/http/api-client", () => ({ api: { patch: vi.fn(async () => ({ success: true })) } }));

const key = "navigation.hiddenPages";
afterEach(() => localStorage.removeItem("vch:navigation-changed"));

function renderCard(value = "", locale: "zh" | "en" = "zh") {
  render(<>
    <SettingsClient
      settings={{ [key]: value }}
      settingUpdateMetadata={{ [key]: { updatedAt: new Date("2026-12-01T12:00:00Z"), actorId: "owner", actorName: "Lin" } }}
      visibleSectionIds={["navigation"]}
    />
    <a href="/servers">Servers</a>
  </>, { locale });
}

it("groups the optional pages as in the sidebar and lets the keyboard hide a page and undo it", async () => {
  const user = userEvent.setup();
  renderCard();
  expect(screen.getByRole("heading", { name: "导航里显示哪些功能" })).toBeVisible();
  expect(screen.getByText(/Lin/)).toBeVisible();
  expect(screen.getAllByRole("checkbox")).toHaveLength(OPTIONAL_NAV_PAGES.size);
  for (const box of screen.getAllByRole("checkbox")) expect(box).toBeChecked();
  expect(screen.queryByRole("button", { name: "全部显示" })).not.toBeInTheDocument();
  const group = screen.getByRole("group", { name: "文件与传输" });
  const media = within(group).getByRole("checkbox", { name: "显示媒体库" });
  expect(media).toHaveAccessibleDescription("在线播放存储里的视频和音频。");
  media.focus();
  await user.keyboard(" ");
  expect(media).not.toBeChecked();
  await user.click(screen.getByRole("button", { name: "全部显示" }));
  expect(media).toBeChecked();
  expect(screen.queryByText(/项已修改/)).not.toBeInTheDocument();
  expect(api.patch).not.toHaveBeenCalled();
});

it("guards unsaved choices, names them in the diff, and refreshes the shell only after a successful save", async () => {
  const user = userEvent.setup();
  renderCard();
  await user.click(screen.getByText("AI 助手"));
  await user.click(screen.getByText("快捷服务"));
  await user.click(screen.getByText("1 项已修改"));
  expect(screen.getByRole("region", { name: "未保存的更改" })).toHaveTextContent("快捷服务、AI 助手");
  await user.click(screen.getByRole("link", { name: "Servers" }));
  const warning = screen.getByRole("dialog", { name: "有设置尚未保存" });
  await user.click(within(warning).getByRole("button", { name: "留在本页" }));
  vi.mocked(api.patch).mockRejectedValueOnce(new Error("Save failed"));
  const save = screen.getByRole("button", { name: "保存" });
  await user.click(save);
  expect(await screen.findByText("Save failed")).toBeVisible();
  expect(router.refresh).not.toHaveBeenCalled();
  expect(localStorage.getItem("vch:navigation-changed")).toBeNull();
  await user.click(save);
  expect(api.patch).toHaveBeenLastCalledWith("/api/settings", { [key]: "/quick-services,/ai" });
  await waitFor(() => expect(router.refresh).toHaveBeenCalledOnce());
  expect(localStorage.getItem("vch:navigation-changed")).toBeTruthy();
  expect(screen.queryByText(/项已修改/)).not.toBeInTheDocument();
  expect(screen.getByRole("checkbox", { name: "显示快捷服务" })).not.toBeChecked();
});

it("saves Show all as an empty list and restores the original order when undoing one edit", async () => {
  const user = userEvent.setup();
  renderCard("/media,/tickets", "en");
  expect(screen.getByRole("heading", { name: "Features in the navigation" })).toBeVisible();
  const media = screen.getByRole("checkbox", { name: "Show Media" });
  expect(media).not.toBeChecked();
  await user.click(media);
  await user.click(media);
  expect(document.querySelector("[data-pending-count]")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Show all" }));
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(api.patch).toHaveBeenCalledWith("/api/settings", { [key]: "" });
  expect(media).toBeChecked();
  expect(screen.queryByRole("button", { name: "Show all" })).not.toBeInTheDocument();
});
