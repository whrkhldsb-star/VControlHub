import { screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

// The unsaved-changes guard of the dialog asks the router before a navigation (S5-P2).
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
const api = vi.hoisted(() => ({ get: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api }));

import { IdentityTemplatesSection } from "../identity-templates-section";
import { MORE_ACTIONS } from "@/test/row-actions";

const template = { id: "tpl_1", name: "值班运维", description: null, permissions: ["server:view"], isBuiltin: false, _count: { members: 0 } };

/** An item of the page's only row menu, once the list has loaded. */
async function rowAction(user: UserEvent, name: string | RegExp) {
  await user.click(await screen.findByRole("button", { name: MORE_ACTIONS }));
  return screen.findByRole("menuitem", { name });
}

describe("IdentityTemplatesSection", () => {
  beforeEach(() => {
    api.get.mockReset();
    api.delete.mockReset();
  });

  it("says why a template could not be deleted in the dialog that asked", async () => {
    // The reason was put on the page, behind the dialog, which just stopped being busy.
    const user = userEvent.setup();
    api.get.mockResolvedValue({ templates: [template] });
    api.delete.mockRejectedValue(new Error("该模板仍被 2 名成员使用"));
    render(<IdentityTemplatesSection />);
    await user.click(await rowAction(user, "删除"));
    const dialog = screen.getByRole("dialog", { name: "删除身份模板" });
    await user.click(within(dialog).getByRole("button", { name: "删除" }));

    expect(await within(dialog).findByText("该模板仍被 2 名成员使用")).toBeVisible();
    expect(screen.getAllByText("该模板仍被 2 名成员使用")).toHaveLength(1);
    expect(within(dialog).getByRole("button", { name: "删除" })).toBeEnabled();

    // Given up: nothing of it stays on the page, nor shows in the next question.
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByText("该模板仍被 2 名成员使用")).toBeNull();
    await user.click(await rowAction(user, "删除"));
    expect(within(screen.getByRole("dialog", { name: "删除身份模板" })).queryByText("该模板仍被 2 名成员使用")).toBeNull();
  });

  it("removes the template from the list once it is deleted", async () => {
    const user = userEvent.setup();
    let deleted = false;
    api.get.mockImplementation(async () => ({ templates: deleted ? [] : [template] }));
    api.delete.mockImplementation(async () => { deleted = true; });
    render(<IdentityTemplatesSection />);
    await user.click(await rowAction(user, "删除"));
    await user.click(within(screen.getByRole("dialog", { name: "删除身份模板" })).getByRole("button", { name: "删除" }));

    expect(api.delete).toHaveBeenCalledWith("/api/identity-templates/tpl_1");
    await waitFor(() => expect(screen.queryByText("值班运维")).toBeNull());
    expect(screen.queryByRole("dialog", { name: "删除身份模板" })).toBeNull();
  });
});
