import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { api } from "@/lib/http/api-client";
import { ShareEditDialog } from "../share-edit-dialog";

vi.mock("@/lib/http/api-client", () => ({ api: { patch: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
const share = { id: "s", name: "Photos", path: "photos", hasPassword: false, permissionLevel: "download", expiresAt: null, maxDownloads: null, accessCount: 0 };
it("keeps zero distinct from explicitly removing an existing limit", async () => {
  const user = userEvent.setup();
  vi.mocked(api.patch).mockResolvedValueOnce({});
  renderWithI18n(<ShareEditDialog share={{ ...share, maxDownloads: 2 }} onClose={vi.fn()} onSaved={vi.fn()} />, { locale: "en" });
  const limit = screen.getByLabelText("Maximum downloads (empty=unlimited)");
  await user.clear(limit);
  await user.type(limit, "0");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  expect(api.patch).not.toHaveBeenCalled();
  await user.clear(limit);
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  expect(api.patch).toHaveBeenCalledWith("/api/share-links", { id: "s", maxDownloads: null });
});

it("keeps dirty edits on Escape until the user explicitly discards them", async () => {
  const user = userEvent.setup(), close = vi.fn();
  renderWithI18n(<ShareEditDialog share={share} onClose={close} onSaved={vi.fn()} />, { locale: "en" });
  const name = screen.getByDisplayValue("Photos");
  await user.type(name, " 2026"); await user.keyboard("{Escape}");
  expect(close).not.toHaveBeenCalled();
  await user.click(await screen.findByRole("button", { name: "Keep editing" }));
  expect(name).toHaveValue("Photos 2026");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Discard and leave" }));
  expect(close).toHaveBeenCalledOnce();
});
it("closes a pristine dialog and saves an edited one without a discard prompt", async () => {
  const user = userEvent.setup(), close = vi.fn(), saved = vi.fn();
  renderWithI18n(<ShareEditDialog share={share} onClose={close} onSaved={saved} />, { locale: "en" });
  await user.keyboard("{Escape}"); expect(close).toHaveBeenCalledOnce();
  vi.mocked(api.patch).mockResolvedValueOnce({});
  await user.type(screen.getByDisplayValue("Photos"), " 2026");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  expect(saved).toHaveBeenCalledOnce(); expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
});
