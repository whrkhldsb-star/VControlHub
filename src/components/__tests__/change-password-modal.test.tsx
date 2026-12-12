import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChangePasswordModal } from "../change-password-modal";
import { I18nProvider } from "@/lib/i18n/provider";

const { post, refresh } = vi.hoisted(() => ({ post: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/lib/http/api-client", async (original) => ({
  ...await original<typeof import("@/lib/http/api-client")>(), api: { post },
}));

function renderModal(locale: "zh" | "en") {
  post.mockReset();
  refresh.mockClear();
  const onClose = vi.fn();
  render(
    <I18nProvider initialLocale={locale}>
      <ChangePasswordModal open onClose={onClose} />
    </I18nProvider>,
  );
  return { onClose };
}

afterEach(() => vi.useRealTimers());

describe("ChangePasswordModal", () => {
  it("exposes a named dialog with described password fields and visibility toggles", async () => {
    const user = userEvent.setup();
    const { onClose } = renderModal("zh");

    const dialog = screen.getByRole("dialog", { name: "修改登录密码" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleDescription("输入当前密码后设置新密码。修改后不会强制退出，下次登录需使用新密码。");

    for (const [label, description] of [
      ["当前密码", "请输入当前正在使用的登录密码。"],
      ["新密码", "至少 8 位，建议混合大小写、数字和符号。"],
      ["确认新密码", "再次输入新密码，避免输错。"],
    ] as const) {
      const input = within(dialog).getByLabelText(label);
      expect(input).toHaveAttribute("type", "password");
      expect(input).toHaveAccessibleDescription(description);

      const field = input.closest("div.grid");
      expect(field).not.toBeNull();
      const showButton = within(field as HTMLElement).getByRole("button", { name: `显示${label}` });
      expect(showButton).toHaveAttribute("aria-pressed", "false");
      await user.click(showButton);
      expect(input).toHaveAttribute("type", "text");
      expect(within(field as HTMLElement).getByRole("button", { name: `隐藏${label}` })).toHaveAttribute("aria-pressed", "true");
    }

    await user.click(screen.getByRole("button", { name: "关闭修改密码弹窗" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders English copy under the en locale (TR-054 i18n closeout)", () => {
    renderModal("en");

    const dialog = screen.getByRole("dialog", { name: "Change login password" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleDescription(
      "Enter your current password to set a new one. The change won't force a logout; the new password is required for the next login.",
    );
    expect(
      screen.getByRole("button", { name: "Close change password modal" }),
    ).toBeInTheDocument();
  });

  it("renders password fields with English labels under en locale", async () => {
    const user = userEvent.setup();
    renderModal("en");

    const dialog = screen.getByRole("dialog", { name: "Change login password" });

    for (const [label, description] of [
      ["Current password", "Enter your current login password."],
      ["New password", "At least 8 characters. Use a mix of upper/lower case, digits and symbols."],
      ["Confirm new password", "Re-enter the new password to avoid typos."],
    ] as const) {
      const input = within(dialog).getByLabelText(label);
      expect(input).toHaveAttribute("type", "password");
      expect(input).toHaveAccessibleDescription(description);

      const field = input.closest("div.grid");
      expect(field).not.toBeNull();
      const showButton = within(field as HTMLElement).getByRole("button", { name: `Show ${label}` });
      expect(showButton).toHaveAttribute("aria-pressed", "false");
      await user.click(showButton);
      expect(input).toHaveAttribute("type", "text");
      expect(within(field as HTMLElement).getByRole("button", { name: `Hide ${label}` })).toHaveAttribute("aria-pressed", "true");
    }

    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save new password" })).toBeInTheDocument();
  });

  it("submits the three fields to the password route and closes only after the success flash", async () => {
    vi.useFakeTimers();
    const { onClose } = renderModal("en");
    post.mockRejectedValueOnce(new Error("Try again")).mockResolvedValueOnce({ success: "Saved" });
    const submit = async () => {
      const current = screen.getByLabelText("Current password") as HTMLInputElement;
      fireEvent.change(current, { target: { value: "before" } });
      fireEvent.change(screen.getByLabelText("New password"), { target: { value: "after" } });
      fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: "after" } });
      await act(async () => { fireEvent.submit(current.form!); });
    };
    await submit();
    expect(post).toHaveBeenCalledWith("/api/account/password", {
      currentPassword: "before", newPassword: "after", confirmPassword: "after",
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Try again");
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(onClose).not.toHaveBeenCalled();
    await submit();
    expect(refresh).toHaveBeenCalledOnce();
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
    await act(async () => { await vi.advanceTimersByTimeAsync(1199); });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
