import { render, screen } from "@testing-library/react";
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import RootLayout from "@/app/layout";
import { getCurrentSession } from "@/lib/auth/server-session";

const cookieGetMock = vi.fn();
const headerGetMock = vi.fn();

vi.mock("@/lib/db", () => import("@/test/empty-settings-db"));
vi.mock("@/lib/i18n/use-switch-locale", () => ({ useSwitchLocale: () => vi.fn() }));
vi.mock("@/lib/preferences/cache-session", () => ({ PreferenceCacheSession: () => <div data-testid="preferences" /> }));

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "geist-sans" }),
  Geist_Mono: () => ({ variable: "geist-mono" }),
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: cookieGetMock })),
  headers: vi.fn(async () => ({ get: headerGetMock })),
}));

vi.mock("@/components/pwa-register", () => ({ PwaRegister: () => <span data-testid="pwa-register" /> }));
vi.mock("@/components/announcements/urgent-announcements", () => ({ UrgentAnnouncements: () => null }));

vi.mock("@/components/sidebar-loader", () => ({
  loadSidebarServices: vi.fn(async () => []),
}));

vi.mock("@/components/app-sidebar", () => ({ AppSidebar: () => <aside data-testid="sidebar-loader" /> }));

vi.mock("@/components/toast-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/toast-provider")>();
  return {
    ...actual,
    ToastProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    useToast: () => ({ addToast: vi.fn() }),
  };
});

vi.mock("@/components/mobile-nav", () => ({
  MobileNav: () => <nav aria-label="移动端底部导航" />,
}));

vi.mock("@/components/global-search", () => ({
  GlobalSearch: () => <div data-testid="global-search" />,
}));

vi.mock("@/components/app-topbar", async () => {
  const { useSessionGate } = await import("@/lib/auth/session-context");
  return {
    // The real top bar holds the notification bell, which reads the session gate.
    AppTopbar: () => <header data-testid="app-topbar" data-gate-roles={useSessionGate().roles.join(",")} />,
  };
});

vi.mock("@/components/keyboard-shortcuts", () => ({
  KeyboardShortcuts: () => <div data-testid="keyboard-shortcuts" />,
}));

vi.mock("@/lib/auth/server-session", () => ({
  getCurrentSession: vi.fn(async () => ({
    userId: "u1",
    username: "admin",
    roles: ["admin"],
    currentTeamId: null,
  })),
}));

vi.mock("@/lib/auth/declared-permissions", () => ({
  loadSidebarDeclaredPermissions: vi.fn(() => ({})),
}));


vi.mock("@/lib/i18n/provider", () => ({
  I18nProvider: ({ children, scope }: { children: React.ReactNode; scope: string }) => <div data-testid="locale" data-scope={scope}>{children}</div>,
  PageCatalog: ({ children }: { children: React.ReactNode }) => <div data-testid="page-catalog">{children}</div>,
}));


vi.mock("@/lib/auth/session", () => ({
  getSessionCookieName: () => "vcontrolhub_session",
}));

async function layoutBody(children: React.ReactNode) {
  const root = await RootLayout({ children });
  if (!React.isValidElement(root)) throw new Error("RootLayout did not return a valid element");
  const rootProps = root.props as { children?: React.ReactNode };
  const body = React.Children.toArray(rootProps.children).find(
    (child) => React.isValidElement(child) && child.type === "body",
  );
  if (!React.isValidElement(body)) throw new Error("RootLayout did not include a body element");
  const bodyProps = body.props as { children?: React.ReactNode };
  return <>{bodyProps.children}</>;
}

async function renderLayoutBody(children: React.ReactNode) {
  return render(await layoutBody(children));
}

describe("RootLayout", () => {
  beforeEach(() => {
    cookieGetMock.mockReset();
    headerGetMock.mockReset();
    headerGetMock.mockReturnValue(null);
  });

  it("does not render authenticated chrome before a session exists", async () => {
    cookieGetMock.mockReturnValue(undefined);

    await renderLayoutBody(<div>登录</div>);

    expect(screen.getByTestId("locale")).toHaveAttribute("data-scope", "public");
    expect(screen.queryByTestId("page-catalog")).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "移动端底部导航" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("global-search")).not.toBeInTheDocument();
  });

  it("keeps authenticated services and worker registration off a redirecting protected page", async () => {
    cookieGetMock.mockReturnValue({ value: "expired-session" });
    headerGetMock.mockImplementation((name: string) => name === "x-vcontrolhub-protected-page" ? "1" : null);
    vi.mocked(getCurrentSession).mockResolvedValueOnce(null);
    await renderLayoutBody(<div>Redirecting</div>);
    expect(screen.queryByTestId("app-topbar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("pwa-register")).not.toBeInTheDocument();
  });

  it("offers only appearance, language and sign-out controls during a forced password change", async () => {
    cookieGetMock.mockReturnValue({ value: "session-token" });
    vi.mocked(getCurrentSession).mockResolvedValueOnce({
      userId: "u1", username: "admin", roles: ["admin"], currentTeamId: null, mustChangePassword: true,
    });
    await renderLayoutBody(<div>修改密码</div>);

    expect(screen.getByRole("main")).toHaveTextContent("修改密码");
    expect(screen.getByTestId("page-catalog")).toHaveTextContent("修改密码");
    expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
      "languageToggle.switchLabel", "theme.toggleToLight", "auth.logout",
    ]);
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    for (const id of ["sidebar-loader", "app-topbar", "preferences", "global-search", "keyboard-shortcuts"]) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
  });

  it("renders mobile navigation and global search for authenticated sessions", async () => {
    cookieGetMock.mockReturnValue({ value: "session-token" });

    await renderLayoutBody(<div>仪表盘</div>);

    expect(screen.getByTestId("locale")).toHaveAttribute("data-scope", "shell");
    expect(await screen.findByTestId("page-catalog")).toHaveTextContent("仪表盘");
    expect(screen.getByTestId("page-catalog")).not.toContainElement(screen.getByTestId("app-topbar"));
    expect(screen.getByTestId("sidebar-loader")).toBeInTheDocument();
    expect(screen.getByTestId("app-topbar")).toBeInTheDocument();
    expect(screen.getByTestId("keyboard-shortcuts")).toBeInTheDocument();
    expect(document.querySelector('a[href="#main-content"]')).not.toBeNull();
    expect(screen.getByRole("main")).toHaveAttribute("id", "main-content");
    expect(screen.getByRole("navigation", { name: "移动端底部导航" })).toBeInTheDocument();
    expect(screen.getByTestId("global-search")).toBeInTheDocument();
  });

  it("lets the top bar and the pages read the session gate, not only the sidebar", async () => {
    // Outside the provider they got an empty gate, which switched off an administrator's "open this customer's
    // notification" and the customer name on the notifications page.
    cookieGetMock.mockReturnValue({ value: "session-token" });
    const { useSessionGate } = await import("@/lib/auth/session-context");
    function Page() {
      return <p data-testid="page-gate">{useSessionGate().roles.join(",")}</p>;
    }

    await renderLayoutBody(<Page />);

    expect(await screen.findByTestId("app-topbar")).toHaveAttribute("data-gate-roles", "admin");
    expect(screen.getByTestId("page-gate")).toHaveTextContent("admin");
  });

  it("keeps one terminal and upload queue across pages, resetting both when the customer changes", async () => {
    const { useOptionalSshTerminal } = await import("@/components/ssh-terminal-context");
    const { useStorageUploads } = await import("@/components/storage/storage-upload-provider");
    let active!: { terminal: ReturnType<typeof useOptionalSshTerminal>; queue: ReturnType<typeof useStorageUploads> };
    function Page({ name }: { name: string }) {
      const terminal = useOptionalSshTerminal();
      const queue = useStorageUploads();
      React.useEffect(() => { active = { terminal, queue }; });
      return <p>{name}</p>;
    }

    cookieGetMock.mockReturnValue({ value: "session-token" });
    const view = await renderLayoutBody(<Page name="Files" />);
    await screen.findByText("Files");
    const first = active;
    expect(first.terminal).not.toBeNull();
    expect(first.queue.scope).toBe("u1:personal");
    view.rerender(await layoutBody(<Page name="Servers" />));
    expect(active.terminal).toBe(first.terminal);
    expect(active.queue).toBe(first.queue);
    vi.mocked(getCurrentSession).mockResolvedValueOnce({ userId: "u1", username: "admin", roles: ["admin"], currentTeamId: "other", mustChangePassword: false });
    view.rerender(await layoutBody(<Page name="Other" />));
    expect(active.terminal).not.toBe(first.terminal);
    expect(active.queue).not.toBe(first.queue);
    expect(active.queue.scope).toBe("u1:other");
  });

  it("hides authenticated chrome on public login pages even when a session cookie still exists", async () => {
    cookieGetMock.mockReturnValue({ value: "session-token" });
    headerGetMock.mockImplementation((name: string) =>
      name === "x-vcontrolhub-public-auth-page" ? "1" : null,
    );

    const { useOptionalSshTerminal } = await import("@/components/ssh-terminal-context");
    function PublicPage() {
      return <div>{useOptionalSshTerminal() ? "SSH" : "欢迎回来"}</div>;
    }
    await renderLayoutBody(<PublicPage />);
    expect(screen.getByText("欢迎回来")).toBeInTheDocument();
    expect(screen.getByTestId("pwa-register")).toBeInTheDocument();

    expect(screen.queryByTestId("sidebar-loader")).not.toBeInTheDocument();
    expect(screen.queryByTestId("app-topbar")).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "移动端底部导航" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("global-search")).not.toBeInTheDocument();
  });
});
