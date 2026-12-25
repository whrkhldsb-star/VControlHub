import { render, screen, act, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GlobalSearch } from "../global-search";
import { getSearchItems } from "../global-search-catalog";
import { I18nProvider } from "@/lib/i18n/provider";

const pushMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}));

function renderGlobalSearch(locale: "zh" | "en" = "zh") {
  return render(
    <I18nProvider initialLocale={locale}>
      <GlobalSearch />
    </I18nProvider>,
  );
}

describe("GlobalSearch", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("hides previous remote matches immediately when the query changes", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ results: [{ label: "Old remote result", href: "/servers", category: "Server" }] })))
      .mockImplementation(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderGlobalSearch("en");
    act(() => window.dispatchEvent(new Event("vcontrolhub:open-global-search")));
    const input = await screen.findByRole("combobox");
    await user.type(input, "remote-old");
    expect(await screen.findByText("Old remote result")).toBeVisible();
    await user.type(input, "-new");
    expect(screen.queryByText("Old remote result")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
  it("makes remote search failures visible and aborts on close", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "Search unavailable" }), { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderGlobalSearch();
    act(() => window.dispatchEvent(new Event("vcontrolhub:open-global-search")));
    await user.type(await screen.findByRole("combobox"), "remote");
    expect(await screen.findByRole("alert")).toHaveTextContent("Search unavailable");
    const signal = fetchMock.mock.calls[0]?.[1].signal as AbortSignal;
    await user.keyboard("{Escape}");
    expect(signal.aborted).toBe(true);
  });
  it("routes to existing application pages from search results", async () => {
    pushMock.mockClear();
    const user = userEvent.setup();
    renderGlobalSearch();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    });
    await user.type(await screen.findByPlaceholderText("搜索页面、操作…"), "快捷服务");
    await user.click(await screen.findByRole("option", { name: /快捷服务/ }));

    expect(pushMock).toHaveBeenCalledWith("/quick-services");
  });

  it.each([["备份", "/backups"], ["设置", "/settings"], ["文件管理", "/files"]])("opens the named page first for %s", async (query, href) => {
    pushMock.mockClear();
    const user = userEvent.setup();
    renderGlobalSearch();
    act(() => window.dispatchEvent(new Event("vcontrolhub:open-global-search")));
    await user.type(await screen.findByRole("combobox"), query + "{Enter}");
    expect(pushMock).toHaveBeenCalledWith(href);
  });

  it.each([
    ["zh", "创建分享链接", "/shares"],
    ["zh", "新建分享", "/shares"],
    ["zh", "生成分享链接", "/shares"],
    ["zh", "新建工单", "/tickets"],
    ["en", "Create a share link", "/shares"],
    ["en", "upload files", "/files"],
  ] as const)("finds the existing page for %s action %s", async (locale, query, href) => {
    pushMock.mockClear();
    const user = userEvent.setup();
    renderGlobalSearch(locale);
    act(() => window.dispatchEvent(new Event("vcontrolhub:open-global-search")));
    await user.type(await screen.findByRole("combobox"), query + "{Enter}");
    expect(pushMock).toHaveBeenCalledWith(href);
  });

  it("lists the pages of a sidebar group when its name is typed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => new Promise(() => {})));
    const user = userEvent.setup();
    renderGlobalSearch();
    act(() => window.dispatchEvent(new Event("vcontrolhub:open-global-search")));
    await user.type(await screen.findByRole("combobox"), "平台运维");
    const options = (await screen.findAllByRole("option")).map((option) => option.textContent ?? "");
    for (const page of ["平台健康", "Hub 主机监控", "备份与迁移", "状态展示页", "状态展示页设置"]) {
      expect(options.some((text) => text.startsWith(page))).toBe(true);
    }
    expect(options.some((text) => text.startsWith("设置"))).toBe(false);
  });

  it("finds a page by the sentence under its name", async () => {
    // The description is shown under each page, but typing words from it found nothing.
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => new Promise(() => {})));
    const user = userEvent.setup();
    renderGlobalSearch();
    act(() => window.dispatchEvent(new Event("vcontrolhub:open-global-search")));
    await user.type(await screen.findByRole("combobox"), "一屏查看");
    expect(await screen.findByRole("option", { name: /仪表盘/ })).toBeInTheDocument();
  });

  it("exposes the search overlay as a labelled dialog and combobox listbox", async () => {
    const user = userEvent.setup();
    renderGlobalSearch();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    });

    expect(await screen.findByRole("dialog", { name: "全局搜索" })).toHaveAttribute("aria-modal", "true");
    const input = screen.getByRole("combobox", { name: "搜索页面和操作" });
    expect(input).toHaveAttribute("aria-controls", "global-search-results");
    expect(screen.getByRole("listbox")).toHaveAttribute("id", "global-search-results");

    await user.type(input, "健康");
    expect(screen.getByRole("option", { name: /平台健康/ })).toHaveAttribute("aria-selected", "true");
  });

  it("opens the navigation drawer on narrow screens without changing the desktop preference", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(width < 1024px)", addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    const user = userEvent.setup();
    const open = vi.fn();
    window.addEventListener("vcontrolhub:open-mobile-nav", open, { once: true });
    const before = document.documentElement.dataset.sidebar;
    renderGlobalSearch();
    act(() => window.dispatchEvent(new Event("vcontrolhub:open-global-search")));
    await user.type(await screen.findByRole("combobox"), "侧边栏");
    await user.click(await screen.findByRole("option", { name: /打开导航菜单/ }));
    expect(open).toHaveBeenCalledOnce();
    expect(document.documentElement.dataset.sidebar).toBe(before);
  });

  it("opens from the visible sidebar search event as well as the keyboard shortcut", async () => {
    renderGlobalSearch();

    act(() => {
      window.dispatchEvent(new Event("vcontrolhub:open-global-search"));
    });

    expect(await screen.findByRole("dialog", { name: "全局搜索" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("combobox", { name: "搜索页面和操作" })).toHaveFocus());
  });

  it("restores focus to the visible opener when Escape closes the dialog", async () => {
    const user = userEvent.setup();
    render(
      <I18nProvider initialLocale="zh">
        <button type="button" onClick={() => window.dispatchEvent(new Event("vcontrolhub:open-global-search"))}>
          全局搜索
        </button>
        <GlobalSearch />
      </I18nProvider>,
    );

    const opener = screen.getByRole("button", { name: "全局搜索" });
    await user.click(opener);
    expect(await screen.findByRole("dialog", { name: "全局搜索" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("combobox", { name: "搜索页面和操作" })).toHaveFocus());

    await user.keyboard("{Escape}");

    await waitFor(() => expect(opener).toHaveFocus());
    expect(screen.queryByRole("dialog", { name: "全局搜索" })).not.toBeInTheDocument();
  });

  it("routes health search results to the real health dashboard page", () => {
    const healthItem = getSearchItems().find((item) => item.label === "平台健康");
    const vpsItem = getSearchItems().find((item) => item.label === "服务器状态");

    expect(healthItem?.href).toBe("/health");
    expect(vpsItem?.href).toBe("/vps-status");
  });

  it("routes personal preference discovery to the unified settings page", () => {
    const hrefs = getSearchItems().map((item) => item.href);
    const personalPreferenceItem = getSearchItems().find((item) => item.label === "个人偏好");

    expect(hrefs).not.toContain("/preferences");
    expect(personalPreferenceItem?.href).toBe("/settings#personal-preferences");
    expect(getSearchItems().find((item) => item.label === "设置")?.keywords).toEqual(
      expect.arrayContaining(["设置", "偏好设置", "系统设置", "个人偏好"]),
    );
  });

  it("does not expose legacy or missing routes in the search catalog", () => {
    const hrefs = getSearchItems().map((item) => item.href);

    expect(hrefs).not.toContain("/system-health");
    expect(hrefs).not.toContain("/quickservice");
    expect(hrefs).not.toContain("/backup");
    expect(hrefs).not.toContain("/ssh");
    expect(hrefs).not.toContain("#password");
    expect(hrefs).not.toContain("#2fa");
  });

  it("covers every sidebar navigation item in the global search catalog", () => {
    const hrefs = new Set(getSearchItems().map((item) => item.href));
    const expectedMainAndSystemHrefs = [
      "/dashboard",
      "/servers",
      "/health",
      "/vps-status",
      "/monitoring",
      "/traffic",
      "/files",
      "/downloads",
      "/operation-tasks",
      "/shares",
      "/backups",
      "/cost-summary",
      "/templates",
      "/deployments",
      "/quick-services",
      "/snippets",
      "/media",
      "/image-bed",
      "/ai",
      "/ai-ops",
      "/announcements",
      "/tickets",
      "/requests",
      "/scheduled-tasks",
      "/alert-rules",
      "/notifications",
      "/settings",
      "/users",
      "/api-tokens",
      "/status",
      "/audit",
    ];

    for (const href of expectedMainAndSystemHrefs) {
      expect(hrefs).toContain(href);
    }
  });

  it("routes 2FA and password actions to self-service account pages", async () => {
    pushMock.mockClear();
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    const user = userEvent.setup();
    renderGlobalSearch();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    });
    await user.type(await screen.findByPlaceholderText("搜索页面、操作…"), "两步验证");
    await user.click(await screen.findByRole("option", { name: /两步验证/ }));

    expect(pushMock).toHaveBeenCalledWith("/account/security");
    expect(dispatchSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "open-2fa-modal" }));
    expect(getSearchItems().find((item) => item.label === "修改密码")?.href).toBe("/account/password?next=%2Faccount%2Fsecurity");
    expect(getSearchItems().find((item) => item.label === "个人偏好")?.href).toBe("/settings#personal-preferences");
    dispatchSpy.mockRestore();
  });

  it("explains an empty result and offers every page again", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ results: [] }))));
    const user = userEvent.setup();
    renderGlobalSearch("en");
    act(() => window.dispatchEvent(new Event("vcontrolhub:open-global-search")));
    const input = await screen.findByRole("combobox");
    await user.type(input, "ж");
    expect(await screen.findByText(/2 or more characters/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show all pages" }));
    expect(input).toHaveValue("");
    expect(screen.getByRole("option", { name: /Dashboard/ })).toBeInTheDocument();
  });

  it("localizes the visible search dialog when the operator switches to English", async () => {
    pushMock.mockClear();
    const user = userEvent.setup();
    renderGlobalSearch("en");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    });

    expect(await screen.findByRole("dialog", { name: "Global search" })).toBeInTheDocument();
    const input = screen.getByRole("combobox", { name: "Search pages and actions" });
    expect(input).toHaveAttribute("placeholder", "Search pages, actions…");
    expect(screen.getByRole("option", { name: /Dashboard.*open work/ })).toBeInTheDocument();
    expect(screen.queryByText("仪表盘")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();

    await user.type(input, "Quick Services");
    await user.click(await screen.findByRole("option", { name: /Quick services/ }));
    expect(pushMock).toHaveBeenCalledWith("/quick-services");
  });
});
