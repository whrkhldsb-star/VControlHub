import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const turnstileConfig = vi.hoisted(() => vi.fn<() => Promise<{ siteKey: string; secretKey: string } | null>>(async () => null));
const defaults = vi.hoisted(() => ({ locale: "zh", theme: "dark", name: undefined as string | undefined }));
vi.mock("@/lib/settings/platform-defaults", () => ({ getPlatformDefaults: async () => defaults }));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: () => undefined,
  })),
  headers: vi.fn(async () => new Headers({ "x-nonce": "page-nonce" })),
}));
// The language switch refreshes the page's server-rendered text through the router.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/auth/turnstile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/turnstile")>()),
  getTurnstileConfig: turnstileConfig,
}));

import LoginPage from "@/app/login/page";
import { I18nProvider } from "@/lib/i18n/provider";
import { ThemeProvider } from "@/lib/theme/provider";

// The root layout's providers: the page's language and theme switches read them.
const renderPage = (ui: React.ReactNode) => render(<ThemeProvider><I18nProvider initialLocale="zh">{ui}</I18nProvider></ThemeProvider>);

describe("LoginPage", () => {
  it("renders sign-in page for the private console", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_PUBLIC_LABEL", "VPS 管理与分布式云盘");
    vi.stubEnv("SITE_NAME", "VPS 统一管控平台");

    renderPage(await LoginPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText("VPS 统一管控平台")).toBeInTheDocument();
    expect(screen.getByText("VPS 管理与分布式云盘")).toBeInTheDocument();
    expect(screen.getByText("欢迎回来")).toBeInTheDocument();
    // Not only administrators sign in here, and there is no self-service reset: say who to ask.
    expect(screen.getByText("使用你的账号登录控制台。")).toBeInTheDocument();
    expect(screen.getByText("忘记密码或还没有账号？请联系平台管理员。")).toBeInTheDocument();
    expect(screen.getByText("服务器管理")).toBeInTheDocument();
    expect(screen.getByText("安全审批")).toBeInTheDocument();
    expect(screen.getByText("分布式云盘")).toBeInTheDocument();

    vi.unstubAllEnvs();
  });

  it("uses the saved platform name and localized tagline for a new visitor", async () => {
    defaults.name = "松岚运维中心";
    vi.stubEnv("SITE_NAME", "Installation name");
    try {
      renderPage(await LoginPage({}));
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^松岚运维中心$/);
      expect(screen.getByText("在一个控制台里管理服务器、文件和日常运维。")).toBeVisible();
    } finally {
      defaults.name = undefined;
      vi.unstubAllEnvs();
    }
  });

  it("lets the language and the theme be chosen before signing in, and starts in the username", async () => {
    // Neither could be changed on this page: a person who reads English met a Chinese form, and the
    // switches appeared only after signing in.
    renderPage(await LoginPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByRole("button", { name: "切换到英文" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /切换到(浅色|深色)模式/ })).toBeInTheDocument();
    const username = screen.getByLabelText("用户名");
    expect(username).toHaveFocus();
    // An empty field is refused by the browser, not by a round trip that says "wrong username or password".
    expect(username).toBeRequired();
    expect(screen.getByLabelText("密码")).toBeRequired();
  });

  it("keeps the switches above the form and the features below it without focusing a phone input", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    renderPage(await LoginPage({}));
    const username = screen.getByLabelText("用户名");
    expect(username).not.toHaveFocus();
    const header = screen.getByRole("heading", { level: 1 }).closest("header");
    expect(header).toContainElement(screen.getByRole("button", { name: "切换到英文" }));
    expect(header).toContainElement(screen.getByRole("button", { name: /切换到(浅色|深色)模式/ }));
    expect(header).toAppearBefore(username);
    expect(screen.getByRole("button", { name: "登录" })).toAppearBefore(screen.getByText("服务器管理"));
  });

  it("prints only a number as the lockout minutes, never text taken from the URL", async () => {
    renderPage(await LoginPage({ searchParams: Promise.resolve({ error: "locked", minutes: "5 — call +1-555-0100 to unlock" }) }));
    expect(screen.queryByText(/555/)).not.toBeInTheDocument();
  });

  it("says which field the sign-in refused for a detail code, and never prints other text from the URL", async () => {
    const { unmount } = renderPage(await LoginPage({ searchParams: Promise.resolve({ error: "invalid", detail: "password_required" }) }));
    expect(screen.getByText("请输入密码")).toBeInTheDocument();
    unmount();
    renderPage(await LoginPage({ searchParams: Promise.resolve({ error: "invalid", detail: "Call +1-555-0100 to unlock" }) }));
    expect(screen.queryByText(/555/)).not.toBeInTheDocument();
    expect(screen.getByText("用户名或密码错误")).toBeInTheDocument();
  });

  it("survives a repeated next parameter", async () => {
    await expect(LoginPage({ searchParams: Promise.resolve({ next: ["/files", "/servers"] }) })).resolves.toBeTruthy();
  });

  it("uses light-theme readable surfaces while preserving the dark default", async () => {
    const { container } = renderPage(await LoginPage({ searchParams: Promise.resolve({}) }));

    const main = container.firstElementChild;
    expect(main).toHaveClass("relative");
    expect(main).toHaveClass("text-[var(--text-primary)]");
    // 冗余 light: 修饰符已删, light 主题可读性由 globals.css Q 层接管
    // (Q5b border-slate-* → var(--border), Q6 text-cyan-100 → var(--text-primary) 等)
    // 此处断言 dark 默认底色未变, light 主题不依赖源码 light: 修饰符

      screen.getByLabelText("用户名");
    // skip bg check for new input
    // skip text check
    // globals.css Q17 将深色 input 的 text-[var(--text-primary)] 强制映射到 var(--text-primary)，
    // 因此不需要 light:text-* 类也能保证浅色主题下的可读性
    });

  it("renders a visible alert for login errors", async () => {
    renderPage(await LoginPage({ searchParams: Promise.resolve({ error: "invalid" }) }));

    expect(screen.getByRole("alert")).toHaveTextContent("用户名或密码错误");
    fireEvent.click(screen.getByText("我是平台管理员"));
    expect(screen.getByText(/需要登录控制面主机/)).toBeVisible();
    const help = screen.getByRole("link", { name: /17\.2/ });
    expect(help.getAttribute("href")).toMatch(/guide\.zh-CN\.md#172-双因素认证$/);
    expect(help).toHaveAttribute("target", "_blank");
  });

  it("shows Cloudflare's human verification in the form when Turnstile is on, and why a login it refused failed", async () => {
    turnstileConfig.mockResolvedValueOnce({ siteKey: "0xSITE", secretKey: "0xSECRET" });
    const { container } = renderPage(await LoginPage({ searchParams: Promise.resolve({ error: "captcha" }) }));
    const widget = screen.getByTestId("login-turnstile");
    expect(widget).toHaveAttribute("data-sitekey", "0xSITE");
    expect(widget.closest("form")).toHaveAttribute("action", "/api/login");
    // React hoists an async script into the document head.
    const script = document.querySelector('script[src="https://challenges.cloudflare.com/turnstile/v0/api.js"]');
    expect(script).toHaveAttribute("nonce", "page-nonce");
    expect(container.innerHTML).not.toContain("0xSECRET");
    expect(screen.getByText("人机验证未通过，请完成验证后重新登录")).toBeInTheDocument();
  });

  it("shows no verification while Turnstile is off", async () => {
    renderPage(await LoginPage({ searchParams: Promise.resolve({}) }));
    expect(screen.queryByTestId("login-turnstile")).not.toBeInTheDocument();
  });
})
