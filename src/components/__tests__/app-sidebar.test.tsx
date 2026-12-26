import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";

import { AppSidebar } from "../app-sidebar";
import { ToastProvider } from "../toast-provider";

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

vi.mock("../sign-out-button", () => ({
  SignOutButton: () => <button type="button">退出登录</button>,
}));

vi.mock("../change-password-modal", () => ({
  ChangePasswordModal: () => null,
}));

vi.mock("../notification-bell", () => ({
  NotificationBell: () => <button type="button" aria-label="通知" />,
}));

vi.mock("../theme-toggle", () => ({
  ThemeToggle: () => <button type="button" aria-label="Switch to light mode" />,
}));

vi.mock("../language-toggle", () => ({
  LanguageToggle: () => <button type="button" aria-label="语言" />,
}));

vi.mock("../customer-switcher", () => ({
  CustomerSwitcher: () => null,
}));

/** The real sidebar tree always mounts inside a ToastProvider (CustomerSwitcher). */
function renderSidebar(props: React.ComponentProps<typeof AppSidebar>) {
  return render(
    <ToastProvider>
      <AppSidebar {...props} />
    </ToastProvider>,
  );
}

describe("AppSidebar", () => {
  it("exposes account security independently from administrator-only settings", async () => {
    const user = userEvent.setup();
    renderSidebar({ username: "admin" });

    expect(screen.getAllByRole("link", { name: /^Settings$/ }).length).toBeGreaterThan(0);
    await user.click(screen.getAllByRole("button", { name: "shell.user.menu" })[0]!);
    expect(screen.getAllByRole("link", { name: "auth.account-security" })[0]).toHaveAttribute("href", "/account/security");
    expect(screen.queryByRole("link", { name: /系统设置/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /偏好设置/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /两步验证/ })).not.toBeInTheDocument();
  });

  it("keeps long account names readable on a dedicated footer row", () => {
    renderSidebar({ username: "qa_cron_1780249023419" });

    const username = screen.getAllByText("qa_cron_1780249023419")[0];
    expect(username).toHaveClass("truncate");
    expect(username).toHaveClass("text-sm");
    expect(username).toHaveAttribute("title", "qa_cron_1780249023419");
  });

  it("shows short usernames like admin without needing hover title only", () => {
    renderSidebar({ username: "admin" });
    const username = screen.getAllByText("admin")[0];
    expect(username).toBeVisible();
    expect(username).toHaveClass("text-[var(--text-primary)]");
  });

  it("renders quick service links as external URLs without squeezing labels", () => {
    renderSidebar({ username: "admin", quickServices: [{ slug: "alist", name: "AList 文件服务", icon: "☁️", path: "http://203.0.113.59:5244/" }] });

    const links = screen.getAllByRole("link", { name: /AList 文件服务/ });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveAttribute("href", "http://203.0.113.59:5244/");
      expect(link).toHaveAttribute("target", "_blank");
    }
    expect(screen.getAllByText("AList 文件服务")[0]).toHaveClass("truncate");
  });

  it("marks sidebar navigation as React-localized chrome", () => {
    renderSidebar({ username: "admin" });

    expect(screen.getAllByRole("navigation")[0]).toHaveAttribute("data-i18n-skip");
  });

  it("keeps ordinary navigation available while running services are still being read", async () => {
    const inventory = Promise.withResolvers<Array<{ slug: string; name: string; icon: string; path: string }>>();
    await act(async () => { renderSidebar({ username: "admin", quickServices: inventory.promise }); });
    expect(screen.getAllByRole("link", { name: /^Settings$/ }).length).toBeGreaterThan(0);
    await act(async () => inventory.resolve([{ slug: "web", name: "Web service", icon: "☁", path: "/web" }]));
    expect(await screen.findAllByRole("link", { name: "Web service" })).toHaveLength(2);
  });

  it("gives a drawer link and its visible favourite separate touch targets", () => {
    const { container } = renderSidebar({ username: "admin" });
    // The drawer opens the current page's group (/settings: organization).
    const link = container.querySelector('#mobile-app-navigation a[href="/users"]')!;
    const star = link.nextElementSibling!;
    expect(link.parentElement).toHaveClass("flex");
    expect(link).toHaveClass("max-lg:min-h-11", "any-pointer-coarse:min-h-11");
    expect(star).toHaveAttribute("aria-pressed", "false");
    expect(star).toHaveClass("max-lg:size-11", "any-pointer-coarse:size-11", "any-pointer-coarse:opacity-100");
    expect(star).not.toHaveClass("absolute");
  });

  it("brings the first link of the group just opened into view", async () => {
    const user = userEvent.setup();
    const { container } = renderSidebar({ username: "admin" });
    const toggle = container.querySelector<HTMLButtonElement>('[aria-controls="nav-group-desktop-apps"]')!;
    const scroll = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      await user.click(toggle);
      await vi.waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: "nearest" }));
      expect(scroll.mock.contexts[0]).toBe(container.querySelector("#nav-group-desktop-apps")?.firstElementChild);
      await user.click(toggle);
      expect(scroll).toHaveBeenCalledOnce();
    } finally {
      Element.prototype.scrollIntoView = original;
      localStorage.removeItem("vch:nav-groups");
    }
  });

  it.each([
    ["below the fold", 900, 1],
    ["in sight", 300, 0],
  ])("brings the current page's entry into sight in the wide-screen sidebar when it is %s, never in the drawer", (_, entryTop, calls) => {
    const scroll = vi.fn();
    const original = Element.prototype.scrollIntoView;
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const top = this.hasAttribute("data-nav-scroll") ? 120 : this.getAttribute("aria-current") === "page" ? entryTop : 0;
      const height = this.hasAttribute("data-nav-scroll") ? 716 : 32;
      return { top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top, toJSON: () => ({}) };
    });
    Element.prototype.scrollIntoView = scroll;
    try {
      const { container } = renderSidebar({ username: "admin" });
      expect(scroll).toHaveBeenCalledTimes(calls);
      if (calls === 0) return;
      expect(scroll).toHaveBeenCalledWith({ block: "center" });
      const scrolled = scroll.mock.contexts[0] as Element;
      expect(scrolled).toHaveAttribute("href", "/settings");
      expect(scrolled).toHaveAttribute("aria-current", "page");
      expect(container.querySelector("#mobile-app-navigation")?.contains(scrolled)).toBe(false);
    } finally {
      Element.prototype.scrollIntoView = original;
      rect.mockRestore();
    }
  });

  it("lets people pin pages to the top of the sidebar", async () => {
    const user = userEvent.setup();
    localStorage.removeItem("vch:nav-pins");
    renderSidebar({ username: "admin" });

    const pinButtons = screen.getAllByRole("button", { name: "shell.nav.pin" });
    await user.click(pinButtons[0]!);

    expect(screen.getAllByRole("button", { name: "shell.nav.unpin" }).length).toBeGreaterThan(0);
    expect(JSON.parse(localStorage.getItem("vch:nav-pins") ?? "[]")).toHaveLength(1);
    localStorage.removeItem("vch:nav-pins");
  });

  it("does not render without an authenticated username", () => {
    renderSidebar({});

    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Dashboard/ })).not.toBeInTheDocument();
  });
});
