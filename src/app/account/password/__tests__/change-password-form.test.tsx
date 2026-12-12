import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import { ChangePasswordForm } from "../change-password-form";

const { post, mockUseSearchParams, router } = vi.hoisted(() => ({
  post: vi.fn(), mockUseSearchParams: vi.fn(), router: { push: vi.fn(), refresh: vi.fn() },
}));
vi.mock("@/lib/http/api-client", async (original) => ({
  ...await original<typeof import("@/lib/http/api-client")>(), api: { post },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => mockUseSearchParams(),
}));

async function submit() {
  const field = screen.getByLabelText("当前密码") as HTMLInputElement;
  fireEvent.change(field, { target: { value: "before" } });
  fireEvent.change(screen.getByLabelText("新密码"), { target: { value: "after" } });
  fireEvent.change(screen.getByLabelText("确认新密码"), { target: { value: "after" } });
  await act(async () => { fireEvent.submit(field.form!); });
}

beforeEach(() => {
  mockUseSearchParams.mockReturnValue(new URLSearchParams(""));
  post.mockReset().mockResolvedValue({ success: "密码已更新。" });
  router.refresh.mockClear();
  router.push.mockClear();
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ChangePasswordForm", () => {
  it("lets operators show and hide each password field while editing", async () => {
    const user = userEvent.setup();

    render(<ChangePasswordForm />);

    for (const label of ["当前密码", "新密码", "确认新密码"]) {
      const input = screen.getByLabelText(label);
      expect(input).toHaveAttribute("type", "password");

      const field = input.closest("div.grid");
      expect(field).not.toBeNull();
      const toggle = within(field as HTMLElement).getByRole("button", { name: `显示${label}` });
      expect(toggle).toHaveAttribute("aria-pressed", "false");

      await user.click(toggle);
      expect(input).toHaveAttribute("type", "text");
      expect(within(field as HTMLElement).getByRole("button", { name: `隐藏${label}` })).toHaveAttribute("aria-pressed", "true");

      await user.click(within(field as HTMLElement).getByRole("button", { name: `隐藏${label}` }));
      expect(input).toHaveAttribute("type", "password");
    }
  });

  it("never offers a skip control — the forced change can only be cleared by setting a new password", () => {
    render(<ChangePasswordForm />);
    expect(screen.queryByRole("button", { name: "暂时跳过" })).not.toBeInTheDocument();
  });
});

describe("ChangePasswordForm redirect", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("改密成功后 1.5s 自动跳到 / (落地页 dashboard)", async () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams(""));

    render(<ChangePasswordForm />);
    await submit();

    expect(router.refresh).toHaveBeenCalledOnce();
    expect(router.push).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("密码已更新。");
    expect(screen.getByRole("status")).toHaveTextContent("1.5s 后自动跳到仪表盘");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(router.push).toHaveBeenCalledWith("/");
  });

  it("改密成功后尊重 ?next= query 跳到指定路径 (1.5s 后)", async () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams("next=/servers"));

    render(<ChangePasswordForm />);
    await submit();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(router.push).toHaveBeenCalledWith("/servers");
  });

  it("names the page it goes back to when another page sent the person here", async () => {
    // The security page links here with ?next=/account/security; the countdown still said "dashboard".
    mockUseSearchParams.mockReturnValue(new URLSearchParams("next=%2Faccount%2Fsecurity"));

    render(<ChangePasswordForm />);
    await submit();

    expect(screen.getByRole("status")).toHaveTextContent("1.5s 后自动跳到账户安全");
    expect(screen.getByRole("button", { name: "立即跳到账户安全" })).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(router.push).toHaveBeenCalledWith("/account/security");
  });

  it("names a page of the navigation it goes on to, and says only that it moves on when the page has no name", async () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams("next=/servers"));
    const view = render(<ChangePasswordForm />);
    await submit();
    expect(screen.getByRole("button", { name: "立即跳到VPS 管理" })).toBeInTheDocument();
    view.unmount();

    mockUseSearchParams.mockReturnValue(new URLSearchParams("next=/no-such-page"));
    render(<ChangePasswordForm />);
    await submit();
    expect(screen.getByRole("status")).toHaveTextContent("1.5s 后自动跳转");
    expect(screen.getByRole("button", { name: "立即跳转" })).toBeInTheDocument();
  });

  it("?next= 以 // 开头 (协议相对 URL) 时回退到 /", async () => {
    mockUseSearchParams.mockReturnValue(new URLSearchParams("next=//evil.example.com"));

    render(<ChangePasswordForm />);
    await submit();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(router.push).toHaveBeenCalledWith("/");
  });

  it("未成功时 countdown / 跳转按钮都不显示", async () => {
    post.mockRejectedValueOnce(new Error("当前密码错误"));
    render(<ChangePasswordForm />);
    await submit();
    expect(screen.getByLabelText("当前密码")).toHaveValue("before");
    expect(router.refresh).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "立即跳到仪表盘" })).not.toBeInTheDocument();
  });
});
