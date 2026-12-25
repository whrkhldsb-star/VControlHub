import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TwoFactorSettings } from "../two-factor-settings";
import { api } from "@/lib/http/api-client";
import { renderWithI18n as renderWithLocale } from "@/lib/i18n/__tests__/test-helpers";

// Wrap with I18nProvider (zh default) so `t(key)` resolves to the original
// Chinese strings these assertions still expect — without it, t(key) returns
// the key itself and `getByRole("button", { name: "开启两步验证" })` would
// fail because the rendered name would be "auth.2fa-enable".
const render = (ui: React.ReactElement) => renderWithLocale(ui, { locale: "zh" });

const refreshMock = vi.fn();

vi.mock("next/image", () => ({
  // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
  default: ({ unoptimized: _unoptimized, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { unoptimized?: boolean }) => <img {...props} />,
}));

vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() } }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));

describe("TwoFactorSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    refreshMock.mockReset();
    Object.defineProperty(window, "location", {
      value: { reload: vi.fn() },
      writable: true,
    });
  });

  it("asks for the current password before starting setup", async () => {
    const user = userEvent.setup();
    render(<TwoFactorSettings enabled={false} />);
    expect(screen.getByRole("button", { name: "开启两步验证" })).toBeDisabled();
    await user.type(screen.getByLabelText("当前密码（用于确认是你本人）"), "x");
    expect(screen.getByRole("button", { name: "开启两步验证" })).toBeEnabled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("surfaces setup API failures with the backend message", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockRejectedValueOnce(new Error("二维码生成失败"));

    render(<TwoFactorSettings enabled={false} />);

    await user.type(screen.getByLabelText("当前密码（用于确认是你本人）"), "pw-123456");
    await user.click(screen.getByRole("button", { name: "开启两步验证" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("二维码生成失败");
    expect(screen.getByRole("button", { name: "开启两步验证" })).toBeEnabled();
  });

  it("keeps the setup panel open when enabling 2FA fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post)
      .mockResolvedValueOnce({ secret: "ABC123", otpauthUrl: "otpauth://totp/demo", qrDataUrl: "data:image/png;base64,AAA", enrollmentToken: "ticket.sig" })
      .mockRejectedValueOnce(new Error("启用失败"));

    render(<TwoFactorSettings enabled={false} />);

    await user.type(screen.getByLabelText("当前密码（用于确认是你本人）"), "pw-123456");
    await user.click(screen.getByRole("button", { name: "开启两步验证" }));
    expect(await screen.findByText("密钥（手动输入）：")).toBeInTheDocument();
    await user.type(screen.getByLabelText("6位验证码"), "123456");
    await user.click(screen.getByRole("button", { name: "确认启用" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("启用失败");
    const input = screen.getByLabelText<HTMLInputElement>("6位验证码");
    expect(input).toHaveAccessibleDescription("启用失败");
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 6]);
    expect(screen.getByText("密钥（手动输入）：")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认启用" })).toBeEnabled();
    await user.keyboard("7");
    expect(input).toHaveValue("7");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(window.location.reload).not.toHaveBeenCalled();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it("refreshes server-rendered settings after successfully enabling 2FA without a full reload", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post)
      .mockResolvedValueOnce({ secret: "ABC123", otpauthUrl: "otpauth://totp/demo", qrDataUrl: "data:image/png;base64,AAA", enrollmentToken: "ticket.sig" })
      .mockResolvedValueOnce({ success: true, recoveryCodes: ["ABCD-EFGH-JKLM", "MNPR-STUV-WXYZ"] });

    render(<TwoFactorSettings enabled={false} />);

    await user.type(screen.getByLabelText("当前密码（用于确认是你本人）"), "pw-123456");
    await user.click(screen.getByRole("button", { name: "开启两步验证" }));
    await user.type(await screen.findByLabelText("6位验证码"), "123456");
    await user.click(screen.getByRole("button", { name: "确认启用" }));

    expect(await screen.findByText("ABCD-EFGH-JKLM")).toBeInTheDocument();
    // Exactly two calls: setup then enable. The seed is never posted back — the
    // signed enrollment ticket is what authorises the enable.
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post).toHaveBeenNthCalledWith(1, "/api/auth/2fa/setup", { currentPassword: "pw-123456" });
    expect(api.post).toHaveBeenLastCalledWith("/api/auth/2fa/enable", { code: "123456", enrollmentToken: "ticket.sig" });
    expect(screen.getByText("这些恢复码只会显示这一次；离开此页面后无法再次查看。")).toBeInTheDocument();
    // Put away only on the person's word: "done" waits for the tick.
    expect(screen.getByRole("button", { name: "完成" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: "我已安全保存" }));
    await user.click(screen.getByRole("button", { name: "完成" }));
    expect(screen.getByRole("button", { name: "关闭两步验证" })).toBeEnabled();
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it("refuses to continue when the setup response carries no enrollment ticket", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({
      secret: "ABC123",
      otpauthUrl: "otpauth://totp/demo",
      qrDataUrl: "data:image/png;base64,AAA",
    });

    render(<TwoFactorSettings enabled={false} />);

    await user.type(screen.getByLabelText("当前密码（用于确认是你本人）"), "pw-123456");
    await user.click(screen.getByRole("button", { name: "开启两步验证" }));

    // Without a ticket there is nothing that could authorise `enable`, so the
    // panel must not open at all rather than fail later at submit time.
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("密钥（手动输入）：")).not.toBeInTheDocument();
  });

  it("replaces recovery codes only after a current authenticator code", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({ success: true, recoveryCodes: ["ABCD-EFGH-JKLM"] });

    render(<TwoFactorSettings enabled />);

    await user.click(screen.getByRole("button", { name: "重新生成恢复码" }));
    await user.type(screen.getByLabelText("验证码或恢复码"), "654321");
    await user.click(screen.getByRole("button", { name: "重新生成恢复码" }));

    expect(await screen.findByText("ABCD-EFGH-JKLM")).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith("/api/auth/2fa/recovery-codes", { code: "654321" });
  });

  // The copy button said nothing either way, and over plain HTTP (no Clipboard API) it did nothing: someone who
  // trusted it and pressed "saved" was left without the codes.
  describe("copying the recovery codes", () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const originalExecCommand = (document as { execCommand?: unknown }).execCommand;
    afterEach(() => {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
      else delete (navigator as { clipboard?: unknown }).clipboard;
      (document as { execCommand?: unknown }).execCommand = originalExecCommand;
    });

    async function showCodes() {
      const user = userEvent.setup();
      vi.mocked(api.post).mockResolvedValueOnce({ success: true, recoveryCodes: ["ABCD-EFGH-JKLM", "MNPR-STUV-WXYZ"] });
      render(<TwoFactorSettings enabled />);
      await user.click(screen.getByRole("button", { name: "重新生成恢复码" }));
      await user.type(screen.getByLabelText("验证码或恢复码"), "654321");
      await user.click(screen.getByRole("button", { name: "重新生成恢复码" }));
      await screen.findByText("ABCD-EFGH-JKLM");
      return user;
    }

    it("says that the codes were copied", async () => {
      const user = await showCodes();
      const writeText = vi.fn(async () => undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

      await user.click(screen.getByRole("button", { name: "复制恢复码" }));

      expect(writeText).toHaveBeenCalledWith("ABCD-EFGH-JKLM\nMNPR-STUV-WXYZ");
      expect(await screen.findByText("已复制到剪贴板")).toBeInTheDocument();
    });

    it("copies without the Clipboard API, as a page served over plain HTTP has to", async () => {
      const user = await showCodes();
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      const copied: string[] = [];
      (document as { execCommand?: unknown }).execCommand = vi.fn(() => {
        const field = document.activeElement;
        if (field instanceof HTMLTextAreaElement) copied.push(field.value);
        return true;
      });

      await user.click(screen.getByRole("button", { name: "复制恢复码" }));

      expect(copied).toEqual(["ABCD-EFGH-JKLM\nMNPR-STUV-WXYZ"]);
      expect(await screen.findByText("已复制到剪贴板")).toBeInTheDocument();
    });

    it("says so when the codes could not be copied, so they are copied by hand before being dismissed", async () => {
      const user = await showCodes();
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      (document as { execCommand?: unknown }).execCommand = vi.fn(() => false);

      await user.click(screen.getByRole("button", { name: "复制恢复码" }));

      expect(await screen.findByText("复制失败，请手动选中恢复码复制。")).toBeInTheDocument();
      expect(screen.getByText("ABCD-EFGH-JKLM")).toBeInTheDocument();
    });
  });

  it("surfaces disable API failures and keeps the disable panel open", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockRejectedValueOnce(new Error("关闭失败"));

    render(<TwoFactorSettings enabled={true} />);

    await user.click(screen.getByRole("button", { name: "关闭两步验证" }));
    await user.type(screen.getByLabelText("验证码或恢复码"), "654321");
    await user.click(screen.getByRole("button", { name: "确认关闭" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("关闭失败");
    expect(screen.getByRole("button", { name: "确认关闭" })).toBeEnabled();
    expect(window.location.reload).not.toHaveBeenCalled();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it("refreshes server-rendered settings after successfully disabling 2FA without a full reload", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({ success: true });

    render(<TwoFactorSettings enabled={true} />);

    await user.click(screen.getByRole("button", { name: "关闭两步验证" }));
    await user.type(screen.getByLabelText("验证码或恢复码"), "654321");
    await user.click(screen.getByRole("button", { name: "确认关闭" }));

    expect(await screen.findByText("未启用")).toBeInTheDocument();
    // Turning it on again starts with the password prompt.
    expect(screen.getByRole("button", { name: "开启两步验证" })).toBeDisabled();
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it("accepts a recovery code when disabling, for users who lost the authenticator", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({ success: true });

    render(<TwoFactorSettings enabled />);

    await user.click(screen.getByRole("button", { name: "关闭两步验证" }));
    // Separators as displayed to the user; the field must not strip letters.
    await user.type(screen.getByLabelText("验证码或恢复码"), "ABCD-EFGH-JKLM");
    expect(screen.getByRole("button", { name: "确认关闭" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "确认关闭" }));

    expect(await screen.findByText("未启用")).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith("/api/auth/2fa/disable", { code: "ABCD-EFGH-JKLM" });
  });

  it("accepts a recovery code when regenerating recovery codes", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({ success: true, recoveryCodes: ["WXYZ-2345-6789"] });

    render(<TwoFactorSettings enabled />);

    await user.click(screen.getByRole("button", { name: "重新生成恢复码" }));
    await user.type(screen.getByLabelText("验证码或恢复码"), "ABCD-EFGH-JKLM");
    await user.click(screen.getByRole("button", { name: "重新生成恢复码" }));

    expect(await screen.findByText("WXYZ-2345-6789")).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith("/api/auth/2fa/recovery-codes", { code: "ABCD-EFGH-JKLM" });
  });

  it("keeps the submit button disabled for input that is neither factor", async () => {
    const user = userEvent.setup();

    render(<TwoFactorSettings enabled />);

    await user.click(screen.getByRole("button", { name: "关闭两步验证" }));
    const field = screen.getByLabelText("验证码或恢复码");
    await user.type(field, "1234");
    expect(screen.getByRole("button", { name: "确认关闭" })).toBeDisabled();
    // 12 chars but with a character outside the recovery-code alphabet (I/O/0/1
    // are excluded to avoid transcription errors).
    await user.clear(field);
    await user.type(field, "ABCDEFGHJKL0");
    expect(screen.getByRole("button", { name: "确认关闭" })).toBeDisabled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("renders English copy when locale is en", () => {
    renderWithLocale(<TwoFactorSettings enabled={false} />, { locale: "en" });

    // Heading and badge are translated.
    expect(screen.getByRole("heading", { name: /Two-factor authentication/ })).toBeInTheDocument();
    expect(screen.getByText("Disabled")).toBeInTheDocument();
    // Idle CTA uses the translated "Enable 2FA" copy; it waits for the password prompt.
    expect(screen.getByLabelText("Current password (to confirm it is you)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enable 2FA" })).toBeDisabled();
  });
});
