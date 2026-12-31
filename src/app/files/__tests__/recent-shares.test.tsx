import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { RecentShares } from "../recent-shares";

it("fetches current shares on demand and points to the actual file name or shared folder", async () => {
  const user = userEvent.setup();
  const info = { storageNode: { id: "node", name: "drive" }, createdAt: new Date().toISOString() };
  const get = vi.spyOn(api, "get").mockResolvedValueOnce({ shares: [
    { ...info, id: "file", path: "rock/a&b.ogg", name: "My song", entryType: "FILE" },
    { ...info, id: "folder", path: "rock/album", name: "Album", entryType: "DIRECTORY" },
  ] }).mockResolvedValueOnce({ shares: [] });
  renderWithI18n(<RecentShares className="" />);
  expect(get).not.toHaveBeenCalled();
  const open = screen.getByRole("button", { name: "最近分享" });
  await user.click(open);
  const dialog = within(screen.getByRole("dialog", { name: "最近分享" }));
  expect(get).toHaveBeenCalledWith("/api/share-links?status=active&pageSize=10", { signal: expect.any(AbortSignal) });
  expect(await dialog.findByRole("link", { name: /My song/ })).toHaveAttribute("href", "/files?path=rock&nodeId=node&q=a%26b.ogg");
  expect(dialog.getByRole("link", { name: /Album/ })).toHaveAttribute("href", "/files?path=rock%2Falbum&nodeId=node");
  expect(dialog.getByRole("link", { name: "查看全部分享" })).toHaveAttribute("href", "/shares");
  await user.keyboard("{Escape}");
  await user.click(open);
  expect(get).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("My song")).toBeNull();
  get.mockRestore();
});
