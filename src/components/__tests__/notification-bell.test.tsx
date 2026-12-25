import type React from "react";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";

import { NotificationBell } from "../notification-bell";
import { useResultsShownOnPage } from "@/lib/ui/results-on-page";
import { api } from "@/lib/http/api-client";

const ws = vi.hoisted(() => ({ state: {
  connected: false,
  hasInitialCount: false,
  lastNotification: null as import("@/lib/notification/publisher").WsNotification | null,
  unreadCount: 0,
} }));

vi.mock("@/lib/ws/ws-client-store", () => ({
  useWsClientSnapshot: () => ws.state,
}));

const navigation = vi.hoisted(() => ({ pathname: "/dashboard" }));
vi.mock("next/navigation", () => ({ usePathname: () => navigation.pathname }));

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), patch: vi.fn(), post: vi.fn() } }));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

describe("NotificationBell", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    window.localStorage.clear();
    ws.state = { connected: false, hasInitialCount: false, lastNotification: null, unreadCount: 0 };
    navigation.pathname = "/dashboard";
    vi.mocked(api.get).mockResolvedValue({ unreadCount: 1, notifications: [] });
  });

  it("leaves the result of a command the AI ran by itself to its card on the AI page, and still counts it", async () => {
    ws.state = { ...ws.state, connected: true, hasInitialCount: true };
    window.localStorage.setItem("vps-preferences", JSON.stringify({ notificationsEnabled: true, notificationSound: false }));
    navigation.pathname = "/ai";
    const view = render(<NotificationBell />, { locale: "en" });
    const notice = (id: string, messageCode: string) => ({
      id, title: id, message: "", messageCode, messageParams: { titleKey: "notification.command.generic" }, createdAt: new Date().toISOString(),
    });
    ws.state = { ...ws.state, lastNotification: notice("step-1", "commandAutoCompleted"), unreadCount: 1 };
    view.rerender(<NotificationBell />);
    ws.state = { ...ws.state, lastNotification: notice("step-2", "commandAutoFailed"), unreadCount: 2 };
    view.rerender(<NotificationBell />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Notifications" })).toHaveTextContent("2");

    // Anything else still announces itself there, and the same result elsewhere does too.
    ws.state = { ...ws.state, lastNotification: notice("waiting", "commandPending"), unreadCount: 3 };
    view.rerender(<NotificationBell />);
    expect(await screen.findByRole("status")).toHaveTextContent("New command pending approval");
    navigation.pathname = "/servers";
    ws.state = { ...ws.state, lastNotification: notice("step-3", "commandAutoCompleted"), unreadCount: 4 };
    view.rerender(<NotificationBell />);
    expect(await screen.findByText("Command run by the AI completed")).toBeInTheDocument();
  });

  it("[r8 C2] raises no toast for the result of a command the open page shows, and still counts it", async () => {
    ws.state = { ...ws.state, connected: true, hasInitialCount: true };
    window.localStorage.setItem("vps-preferences", JSON.stringify({ notificationsEnabled: true, notificationSound: false }));
    navigation.pathname = "/ai";
    function Conversation({ ran }: { ran: string[] }) {
      useResultsShownOnPage(ran);
      return <NotificationBell />;
    }
    const notice = (id: string, messageCode: string, requestId: string) => ({
      id, title: id, message: "", messageCode, messageParams: { titleKey: "notification.command.generic", requestId }, createdAt: new Date().toISOString(),
    });
    const view = render(<Conversation ran={["req-restart"]} />, { locale: "en" });
    ws.state = { ...ws.state, lastNotification: notice("restarted", "commandCompleted", "req-restart"), unreadCount: 1 };
    view.rerender(<Conversation ran={["req-restart"]} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Notifications" })).toHaveTextContent("1");

    // A command the page does not show still announces its result, and so does this one once the page is gone.
    ws.state = { ...ws.state, lastNotification: notice("elsewhere", "commandCompleted", "req-other"), unreadCount: 2 };
    view.rerender(<Conversation ran={["req-restart"]} />);
    expect(await screen.findByRole("status")).toHaveTextContent("Command execution completed");
    view.rerender(<Conversation ran={[]} />);
    ws.state = { ...ws.state, lastNotification: notice("restarted-again", "commandFailed", "req-restart"), unreadCount: 3 };
    view.rerender(<Conversation ran={[]} />);
    expect(await screen.findByText("Command execution failed")).toBeInTheDocument();
  });

  it("applies notification preferences to new alerts while keeping the inbox count", async () => {
    ws.state = { ...ws.state, connected: true, hasInitialCount: true };
    window.localStorage.setItem("vps-preferences", JSON.stringify({ notificationsEnabled: false }));
    const view = render(<NotificationBell />, { locale: "en" });
    const note = { id: "quiet", title: "Silent item", message: "body", createdAt: new Date().toISOString() };
    ws.state = { ...ws.state, lastNotification: note, unreadCount: 1 };
    view.rerender(<NotificationBell />);
    expect(screen.queryByText("Silent item")).not.toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument();
    window.localStorage.setItem("vps-preferences", JSON.stringify({ notificationsEnabled: true, notificationSound: false }));
    ws.state = { ...ws.state, lastNotification: { ...note, id: "loud", title: "New alert" } };
    view.rerender(<NotificationBell />);
    expect(await screen.findByText("New alert")).toBeInTheDocument();
    ws.state = { ...ws.state, lastNotification: note };
    view.rerender(<NotificationBell />);
    expect(screen.queryByText("Silent item")).not.toBeInTheDocument();
  });

  it("surfaces notification list load errors in the dropdown", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockRejectedValue(new Error("Notification API unavailable"));

    render(<NotificationBell />, { locale: "en" });
    await user.click(screen.getByRole("button", { name: "Notifications" }));

    expect(await screen.findByText("Notification API unavailable")).toBeInTheDocument();
    expect(screen.queryByText("No notifications")).not.toBeInTheDocument();
  });

  it("polls only the count while closed and requests the list on open", async () => {
    render(<NotificationBell />, { locale: "en" });
    expect(await screen.findByText("1")).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith("/api/notifications?countOnly=1", { signal: expect.any(AbortSignal) });
    expect(vi.mocked(api.get).mock.calls.map(([url]) => url)).not.toContain("/api/notifications?unreadFirst=1");
    await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
    expect(api.get).toHaveBeenCalledWith("/api/notifications?unreadFirst=1", { signal: expect.any(AbortSignal) });
  });

  it("asks for no count when the live connection brings one in its first second", async () => {
    vi.useFakeTimers();
    const view = render(<NotificationBell />, { locale: "en" });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    ws.state = { ...ws.state, connected: true };
    view.rerender(<NotificationBell />);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    ws.state = { ...ws.state, hasInitialCount: true, unreadCount: 3 };
    view.rerender(<NotificationBell />);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(screen.getByRole("button", { name: "Notifications" })).toHaveTextContent("3");
    expect(api.get).not.toHaveBeenCalled();
  });

  it("recovers the badge with a count-only read when a connected socket has no initial count", async () => {
    ws.state = { ...ws.state, connected: true };
    vi.mocked(api.get).mockResolvedValue({ unreadCount: 4 });
    render(<NotificationBell />, { locale: "en" });
    expect(await screen.findByText("4")).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith("/api/notifications?countOnly=1", { signal: expect.any(AbortSignal) });
    expect(vi.mocked(api.get).mock.calls.map(([url]) => url)).not.toContain("/api/notifications?unreadFirst=1");
  });

  it("discards a count in flight before the first authoritative frame, even after disconnect", async () => {
    ws.state = { ...ws.state, connected: true };
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));
    let resolve!: (value: { unreadCount: number }) => void;
    vi.mocked(api.get).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const view = render(<NotificationBell />, { locale: "en" });
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledOnce());
    ws.state = { ...ws.state, hasInitialCount: true, unreadCount: 7 };
    view.rerender(<NotificationBell />);
    expect(screen.getByText("7")).toBeInTheDocument();
    ws.state = { ...ws.state, connected: false, hasInitialCount: false };
    view.rerender(<NotificationBell />);
    await act(async () => resolve({ unreadCount: 1 }));
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.queryByText("1")).not.toBeInTheDocument();
  });

  it.each(["visible", "frame", "disconnect", "unmount"])("defers a hidden manual-mode reconnect read until visible, unless superseded: %s", async event => {
    vi.useFakeTimers();
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      const view = render(<NotificationBell />, { locale: "en" });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      ws.state = { ...ws.state, connected: true };
      view.rerender(<NotificationBell />);
      expect(api.get).not.toHaveBeenCalled();
      if (event === "unmount") view.unmount();
      else if (event !== "visible") {
        ws.state = { ...ws.state, connected: event === "frame", hasInitialCount: event === "frame", unreadCount: 7 };
        view.rerender(<NotificationBell />);
      }
      hidden.mockReturnValue(false);
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); document.dispatchEvent(new Event("visibilitychange")); });
      if (event === "visible") {
        expect(api.get).toHaveBeenCalledExactlyOnceWith("/api/notifications?countOnly=1", { signal: expect.any(AbortSignal) });
        expect(screen.getByRole("button", { name: "Notifications" })).toHaveTextContent("1");
      } else expect(api.get).not.toHaveBeenCalled();
    } finally { hidden.mockRestore(); }
  });

  it.each(["all", "single"].flatMap(action => ["result", "error"].map(answer => ({ action, answer }))))(
    "ignores an older list $answer after a successful mark-$action read", async ({ action, answer }) => {
      window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));
      const row = { id: "unread", title: "Scope changed", message: "m", type: "system", isRead: false, actionUrl: "/notifications", createdAt: new Date().toISOString() };
      const list = { unreadCount: 1, notifications: [row] };
      let finish!: () => void;
      vi.mocked(api.get).mockResolvedValueOnce(list).mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => answer === "result" ? resolve(list) : reject(new Error("Old list failed"));
      }));
      vi.mocked(api.patch).mockResolvedValueOnce({ success: true });
      render(<NotificationBell />, { locale: "en" });
      const bell = screen.getByRole("button", { name: "Notifications" });
      await userEvent.click(bell);
      const link = () => screen.getByRole("link", { name: /Scope changed/ });
      expect(link()).not.toHaveClass("opacity-70");
      await userEvent.click(bell); await userEvent.click(bell);
      if (action === "all") await userEvent.click(screen.getByRole("button", { name: "Mark all read" }));
      else {
        // Opened in another tab: the panel stays, and with it the list the old answer would overwrite.
        link().addEventListener("click", event => event.preventDefault(), { once: true });
        fireEvent.click(link(), { ctrlKey: true });
      }
      expect(api.patch).toHaveBeenCalledWith("/api/notifications",
        action === "all" ? { markAllAsRead: true } : { action: "markAsRead", notificationId: "unread" },
        { keepalive: action === "single" });
      await act(async () => finish());
      expect(link()).toHaveClass("opacity-70");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(bell).toHaveTextContent("");
      expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
    });

  it("keeps the inbox count through an ordinary notification until the first socket count", async () => {
    ws.state = { ...ws.state, connected: true };
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));
    vi.mocked(api.get).mockImplementation(async url => ({ unreadCount: String(url).includes("countOnly") ? 1 : 4, notifications: [] }));
    const view = render(<NotificationBell />, { locale: "en" });
    expect(await screen.findByText("1")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
    expect(await screen.findByText("4")).toBeInTheDocument();
    ws.state = { ...ws.state, lastNotification: { id: "new", title: "New item", message: "m", createdAt: new Date().toISOString() } };
    view.rerender(<NotificationBell />);
    expect(screen.getByText("New item")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it("clears a recovered badge when the reconnected socket reports zero", async () => {
    vi.mocked(api.get).mockResolvedValue({ unreadCount: 4 });
    const view = render(<NotificationBell />, { locale: "en" });
    expect(await screen.findByText("4")).toBeInTheDocument();
    ws.state = { ...ws.state, connected: true };
    view.rerender(<NotificationBell />);
    expect(await screen.findByText("4")).toBeInTheDocument();
    ws.state = { ...ws.state, hasInitialCount: true, unreadCount: 0 };
    view.rerender(<NotificationBell />);
    expect(screen.getByRole("button", { name: "Notifications" })).toHaveTextContent("");
    expect(screen.queryByText("4")).not.toBeInTheDocument();
  });

  it("does not optimistically mark all as read when the API fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("Mark all read API failed"));
    vi.mocked(api.get).mockResolvedValue({
      unreadCount: 1,
      notifications: [{
        id: "n_unread",
        type: "system",
        title: "Pending notification",
        message: "Should remain unread when API fails",
        isRead: false,
        actionUrl: "/notifications",
        createdAt: "2026-05-25T00:00:00.000Z",
      }],
    });
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));

    render(<NotificationBell />, { locale: "en" });
    await user.click(screen.getByRole("button", { name: "Notifications" }));
    expect(await screen.findByText("Pending notification")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Mark all read" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Mark all read API failed");
    expect(screen.getByText("Pending notification").closest("a")).not.toHaveClass("opacity-60");
  });

  it("falls back to notifications page for unsafe notification action URLs", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValue({
        unreadCount: 1,
        notifications: [{
          id: "n_unsafe",
          type: "system",
          title: "Dangerous notification link",
          message: "Should not open script links",
          isRead: false,
          actionUrl: "javascript:alert(1)",
          createdAt: "2026-05-25T00:00:00.000Z",
        }],
      });
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));

    render(<NotificationBell />, { locale: "en" });
    await user.click(screen.getByRole("button", { name: "Notifications" }));

    const notificationLink = (await screen.findByText("Dangerous notification link")).closest("a");
    expect(notificationLink).toHaveAttribute("href", "/notifications");
  });

  it("uses the saved global refresh interval for fallback polling", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 60 }));
    const setIntervalSpy = vi.spyOn(window, "setInterval");

    render(<NotificationBell />, { locale: "en" });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
    expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 30_000);
  });

  it("disables fallback unread-count polling when the saved refresh preference is manual", async () => {
    vi.useFakeTimers();
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));
    const setIntervalSpy = vi.spyOn(window, "setInterval");

    render(<NotificationBell />, { locale: "en" });

    expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 30_000);
    expect(api.get).not.toHaveBeenCalled();
  });

  it("loads the list again each time the panel opens", async () => {
    // Opened, closed and opened again: the second opening showed the first
    // list without a request, so with no live connection and manual refresh
    // a read, deleted or new notification never appeared.
    const user = userEvent.setup();
    // Manual refresh: nothing polls, so every request is the panel's.
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));
    const lists: string[] = [];
    vi.mocked(api.get).mockImplementation(async (url) => {
      lists.push(String(url));
      return { unreadCount: 1, notifications: [{ id: `n${lists.length}`, title: `Title ${lists.length}`, message: "m", type: "info", isRead: false, createdAt: new Date().toISOString() }] };
    });
    render(<NotificationBell />, { locale: "en" });
    const trigger = screen.getByRole("button", { name: "Notifications" });
    for (let round = 1; round <= 3; round++) {
      await user.click(trigger);
      expect(await screen.findByText(`Title ${round}`)).toBeInTheDocument();
      await user.click(trigger);
    }
    expect(lists).toHaveLength(3);
  });

  it("shows a notification once when the list already holds what the live connection then delivers", async () => {
    // The row is in the database before it is pushed: a list loaded in between has it, and the push added it again.
    const user = userEvent.setup();
    ws.state = { ...ws.state, connected: true, hasInitialCount: true };
    const row = { id: "n_live", type: "system", title: "Backup finished", message: "m", isRead: false, actionUrl: null, createdAt: "2026-11-11T00:00:00.000Z" };
    vi.mocked(api.get).mockResolvedValue({ unreadCount: 1, notifications: [row, { ...row, id: "n_old", title: "Older one" }] });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const view = render(<NotificationBell />, { locale: "en" });
    await user.click(screen.getByRole("button", { name: "Notifications" }));
    expect(await screen.findByText("Backup finished")).toBeInTheDocument();

    ws.state = { ...ws.state, lastNotification: row };
    view.rerender(<NotificationBell />);

    expect(screen.getAllByText("Backup finished")).toHaveLength(1);
    // The list's own copy stays where it was.
    const titles = screen.getAllByText(/Backup finished|Older one/).map((node) => node.textContent);
    expect(titles).toEqual(["Backup finished", "Older one"]);
    expect(errors.mock.calls.filter((call) => String(call[0]).includes("same key"))).toEqual([]);
    errors.mockRestore();
  });

  it("takes good news that arrives live as read: it is listed, and opening it has nothing to mark", async () => {
    const user = userEvent.setup();
    ws.state = { ...ws.state, connected: true, hasInitialCount: true };
    vi.mocked(api.get).mockResolvedValue({ unreadCount: 0, notifications: [] });
    const view = render(<NotificationBell />, { locale: "en" });
    await user.click(screen.getByRole("button", { name: "Notifications" }));
    const live = (id: string, title: string, isRead?: boolean) => {
      ws.state = { ...ws.state, lastNotification: { id, title, message: "m", actionUrl: "/requests", isRead, createdAt: "2026-12-23T00:00:00.000Z" } };
      view.rerender(<NotificationBell />);
    };
    live("good", "Command done", true);
    live("bad", "Command failed");
    // A read entry is dimmed; an unread one carries the dot.
    const entry = (title: string) => screen.getByText(title).closest("a")!;
    expect(entry("Command done").className).toContain("opacity-70");
    expect(entry("Command failed").className).not.toContain("opacity-70");
    vi.mocked(api.patch).mockResolvedValue({});
    await user.click(entry("Command done"));
    expect(api.patch).not.toHaveBeenCalled();
  });

  it("keeps a live notification when the list requested before it arrives last", async () => {
    ws.state = { ...ws.state, connected: true, hasInitialCount: true };
    const list = Promise.withResolvers<unknown>();
    vi.mocked(api.get).mockReturnValueOnce(list.promise);
    const view = render(<NotificationBell />, { locale: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Notifications" }));
    const notice = { id: "new", title: "New incident", message: "down", createdAt: new Date().toISOString() };
    ws.state = { ...ws.state, lastNotification: notice, unreadCount: 1 };
    view.rerender(<NotificationBell />);
    expect(screen.getByText("New incident")).toBeInTheDocument();
    await act(async () => { list.resolve({ notifications: [], unreadCount: 0 }); });
    expect(screen.queryByText("New incident")).toBeInTheDocument();
    expect(screen.queryByText("No notifications")).not.toBeInTheDocument();
  });

  it("renders the dropdown as an accessible popover and closes it with Escape", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get)
      .mockResolvedValueOnce({ unreadCount: 0 })
      .mockResolvedValueOnce({ unreadCount: 0, notifications: [] });

    render(<NotificationBell />, { locale: "en" });
    const trigger = screen.getByRole("button", { name: "Notifications" });
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await user.click(trigger);

    expect(await screen.findByRole("dialog", { name: "Notifications" })).toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("No notifications")).toHaveClass("text-[var(--text-muted)]");

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog", { name: "Notifications" })).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("closes with a notice that is opened here, and stays for one opened in another tab", async () => {
    vi.mocked(api.get).mockResolvedValue({
      unreadCount: 0,
      notifications: [{ id: "n1", title: "Alert: web-1", message: "down", isRead: true, actionUrl: "/alert-rules?incident=i1", createdAt: new Date().toISOString() }],
    });
    const user = userEvent.setup();
    render(<NotificationBell />, { locale: "en" });
    await user.click(screen.getByRole("button", { name: "Notifications" }));
    const link = await screen.findByRole("link", { name: /Alert: web-1/ });
    link.addEventListener("click", (event) => event.preventDefault());
    await user.keyboard("{Control>}");
    await user.click(link);
    await user.keyboard("{/Control}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(link);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("uses client-side Next links for notification navigation targets", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValue({
        unreadCount: 1,
        notifications: [{
          id: "n_internal",
          type: "system",
          title: "Internal notification link",
          message: "Should use Next Link for client-side navigation",
          isRead: false,
          actionUrl: "/servers",
          createdAt: "2026-05-25T00:00:00.000Z",
        }],
      });
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));

    render(<NotificationBell />, { locale: "en" });
    await user.click(screen.getByRole("button", { name: "Notifications" }));

    expect(await screen.findByRole("link", { name: /Internal notification link/ })).toHaveAttribute("href", "/servers");
    expect(screen.getByRole("link", { name: "View all notifications" })).toHaveAttribute("href", "/notifications");
  });

  it("shows loading instead of premature empty state, focuses the dialog heading on open, and restores focus on Close or Escape", async () => {
    const user = userEvent.setup();
    window.localStorage.setItem("vps-preferences", JSON.stringify({ autoRefreshInterval: 0 }));
    let resolveList!: (value: { unreadCount: number; notifications: never[] }) => void;
    vi.mocked(api.get).mockImplementationOnce(() => new Promise((resolve) => { resolveList = resolve; }));

    render(<NotificationBell />, { locale: "en" });
    const trigger = screen.getByRole("button", { name: "Notifications" });
    await user.click(trigger);

    expect(screen.getByRole("heading", { name: "Notifications" })).toHaveFocus();
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    expect(screen.queryByText("No notifications")).not.toBeInTheDocument();

    await act(async () => resolveList({ unreadCount: 0, notifications: [] }));
    expect(screen.getByText("No notifications")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Notifications" })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
