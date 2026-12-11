import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { ShareEditDialog } from "../share-edit-dialog";

vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
const share = { id: "s", name: "Photos", path: "photos", hasPassword: false, permissionLevel: "download", expiresAt: null, maxDownloads: null, accessCount: 0 };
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
  vi.mocked(csrfFetch).mockResolvedValueOnce({});
  await user.type(screen.getByDisplayValue("Photos"), " 2026");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  expect(saved).toHaveBeenCalledOnce(); expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
});
