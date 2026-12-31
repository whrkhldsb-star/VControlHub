import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { NotificationListClient } from "../notification-list-client";
import { publishInboxChange } from "@/lib/hooks/use-inbox-changes";
import { api } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { MORE_ACTIONS, openRowMenuItem } from "@/test/row-actions";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const unreadNotification = {
  id: "n_1",
  type: "system",
  title: "需要处理的通知",
  message: "请检查系统状态",
  isRead: false,
  actionUrl: "/health",
  createdAt: "2026-05-25T00:00:00.000Z",
};
const INITIAL_NOW = "2026-05-25T00:05:00.000Z";

describe("NotificationListClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shares arrivals and committed read state with the bell without double-counting a push", () => {
    render(<NotificationListClient initialNotifications={[unreadNotification]} initialUnreadCount={1} initialNow={INITIAL_NOW} />);
    const row = { ...unreadNotification, id: "n_2", title: "新消息" };
    act(() => {
      publishInboxChange({ kind: "arrival", row });
      publishInboxChange({ kind: "arrival", row });
    });
    expect(screen.getByText("2 条未读通知")).toBeInTheDocument();
    expect(screen.getAllByText("新消息")).toHaveLength(1);
    act(() => publishInboxChange({ kind: "read" }));
    expect(screen.getByText("所有通知已读")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "标为已读" })).toBeNull();
  });

  it("moves relative times on while the page stays open", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date(INITIAL_NOW));
    try {
      render(<NotificationListClient initialNotifications={[unreadNotification]} initialUnreadCount={1} initialNow={INITIAL_NOW} />);
      expect(screen.getByText("5 分钟前")).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(3 * 60 * 60_000); });
      expect(screen.getByText("3 小时前")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows an error and keeps unread state when marking one notification fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockRejectedValue(new Error("单条已读失败"));

    render(<NotificationListClient initialNotifications={[unreadNotification]} initialUnreadCount={1} initialNow={INITIAL_NOW} />);

    await user.click(screen.getByRole("button", { name: "标为已读" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("单条已读失败");
    expect(screen.getByRole("button", { name: "标为已读" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "全部标记已读" })).toBeInTheDocument();
  });

  it("updates the page header after marking all read", async () => {
    vi.mocked(api.patch).mockResolvedValue({});
    const user = userEvent.setup();
    render(<NotificationListClient initialNotifications={[unreadNotification]} initialUnreadCount={1} initialNow={INITIAL_NOW} />);
    const header = within(screen.getByRole("banner"));
    expect(header.getByText("1 条未读通知")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "全部标记已读" }));
    expect(header.getByText("所有通知已读")).toBeInTheDocument();
  });

  it.each(["markAllAsRead", "deleteRead"])("continues paging after %s without restoring the old page", async (action) => {
    const user = userEvent.setup();
    const oldPage = Promise.withResolvers<unknown>();
    const older = { ...unreadNotification, id: "n_2", title: "更早的通知", isRead: action === "deleteRead" };
    const fresh = action === "deleteRead" ? [] : [{ ...older, isRead: true }];
    vi.mocked(api.get).mockReturnValueOnce(oldPage.promise).mockResolvedValue({ notifications: fresh, hasMore: false });
    vi.mocked(api.patch).mockResolvedValue({ deleted: 1 });
    render(<NotificationListClient initialNotifications={[unreadNotification]} initialHasMore initialUnreadCount={older.isRead ? 1 : 2} initialNow={INITIAL_NOW} />);

    await user.click(screen.getByRole("button", { name: "加载更多" }));
    if (action === "deleteRead") {
      await user.click(screen.getByRole("button", { name: "清除已读" }));
      await user.click(screen.getByRole("button", { name: "删除已读通知" }));
    } else {
      await user.click(screen.getByRole("button", { name: "全部标记已读" }));
    }
    await act(async () => { oldPage.resolve({ notifications: [older], hasMore: false }); });

    if (action === "deleteRead") {
      expect(screen.queryByText(older.title)).not.toBeInTheDocument();
      expect(screen.getByText("1 条未读通知")).toBeInTheDocument();
    } else {
      expect(await screen.findByText(older.title)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "标为已读" })).not.toBeInTheDocument();
    }
    const reads = vi.mocked(api.get).mock.calls;
    expect(reads).toHaveLength(2);
    expect(reads[1]?.[0]).toBe(reads[0]?.[0]);
  });

  it("names the selected notification and sends no delete request on cancel", async () => {
    const user = userEvent.setup();
    render(<NotificationListClient initialNotifications={[unreadNotification]} initialUnreadCount={1} initialNow={INITIAL_NOW} />);
    await user.click(await openRowMenuItem(user, "删除"));
    expect(screen.getByRole("dialog")).toHaveTextContent("永久删除通知“需要处理的通知”");
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(api.delete).not.toHaveBeenCalled();
    expect(screen.getByText("需要处理的通知")).toBeVisible();
  });

  it("shows an error and keeps the notification visible when deletion fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.delete).mockRejectedValue(new Error("删除通知失败"));

    render(<NotificationListClient initialNotifications={[unreadNotification]} initialUnreadCount={1} initialNow={INITIAL_NOW} />);

    await user.click(await openRowMenuItem(user, "删除"));
    await user.click(screen.getByRole("button", { name: "确认删除" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("删除通知失败");
    expect(screen.getByText("需要处理的通知")).toBeInTheDocument();
    expect(screen.queryByText("暂无通知")).not.toBeInTheDocument();
  });

  it("says so when the unread view has nothing to show, with the way back to everything", async () => {
    // "Unread only" with everything read was a blank area under the filter.
    const user = userEvent.setup();
    render(<NotificationListClient initialNotifications={[{ ...unreadNotification, isRead: true }]} initialUnreadCount={0} initialNow={INITIAL_NOW} />);

    await user.click(screen.getByRole("button", { name: "只看未读" }));
    expect(screen.queryByText("需要处理的通知")).not.toBeInTheDocument();
    expect(screen.getByText("所有通知已读")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "查看全部通知" }));
    expect(screen.getByText("需要处理的通知")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "只看未读" })).toHaveAttribute("aria-pressed", "false");
  });

  it("does not call everything read while unread notifications are further down the list", async () => {
    const user = userEvent.setup();
    // A full first page (50) means there is more on the server.
    const firstPage = Array.from({ length: 50 }, (_, index) => ({ ...unreadNotification, id: `n_${index}`, isRead: true }));
    vi.mocked(api.get).mockResolvedValue({ notifications: [], hasMore: false });
    render(<NotificationListClient initialNotifications={firstPage} initialUnreadCount={3} initialNow={INITIAL_NOW} />);

    await user.click(screen.getByRole("button", { name: /只看未读/ }));
    expect(screen.queryByText("所有通知已读")).not.toBeInTheDocument();
    expect(screen.getByText("还有 3 条未读通知在更早的记录里")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "加载更多" })).toBeInTheDocument();
  });

  it("falls back to the notification center for unsafe action URLs", () => {
    render(
      <NotificationListClient
        initialNotifications={[{ ...unreadNotification, actionUrl: "javascript:alert(1)" }]}
        initialUnreadCount={1}
        initialNow={INITIAL_NOW}
      />,
    );

    expect(screen.getByRole("link", { name: "查看详情" })).toHaveAttribute("href", "/notifications");
  });

  it("wraps the full inbox title including an unbroken server name", () => {
    const title = "project-" + "x".repeat(90) + " 等待异地同步";
    render(<NotificationListClient initialNotifications={[{ ...unreadNotification, title }]} initialUnreadCount={1} initialNow={INITIAL_NOW} />);
    const heading = screen.getByRole("heading", { name: title });
    expect(heading).toHaveClass("wrap-anywhere");
    expect(heading).not.toHaveClass("truncate");
  });

  it("keeps deleting reachable by keyboard, in the row's menu and in the danger tone", async () => {
    const user = userEvent.setup();
    render(<NotificationListClient initialNotifications={[unreadNotification]} initialUnreadCount={1} initialNow={INITIAL_NOW} />);

    // Marking as read stands on the row; deleting waits in its menu, behind a shared ActionButton with a focus ring.
    expect(screen.getByRole("button", { name: "标为已读" })).toBeInTheDocument();
    const more = screen.getByRole("button", { name: MORE_ACTIONS });
    expect(more).toHaveAttribute("data-action-button");
    expect(more.closest("article")).toHaveClass("focus-within:ring-2");
    more.focus();
    await user.keyboard("{Enter}");
    const remove = await screen.findByRole("menuitem", { name: "删除" });
    expect(remove).toHaveAttribute("data-danger");
    expect(remove).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(more).toHaveFocus();
  });

  it("counts a notification once when its mark-read and delete finish together", async () => {
    // The delete took the notification as unread from the list it started
    // with; mark-read had already counted it: the badge lost the other one.
    const user = userEvent.setup();
    const second = { ...unreadNotification, id: "n_2", title: "第二条通知" };
    const answers: Array<() => void> = [];
    const pending = () => new Promise<void>((resolve) => { answers.push(resolve); });
    vi.mocked(api.patch).mockImplementationOnce(pending);
    vi.mocked(api.delete).mockImplementationOnce(pending);
    render(<NotificationListClient initialNotifications={[unreadNotification, second]} initialUnreadCount={2} initialNow={INITIAL_NOW} />);

    const first = screen.getByText("需要处理的通知").closest("li") ?? screen.getByText("需要处理的通知").parentElement!.parentElement!;
    await user.click(within(first as HTMLElement).getByRole("button", { name: "标为已读" }));
    await user.click(await openRowMenuItem(user, "删除", first as HTMLElement));
    await user.click(screen.getByRole("button", { name: "确认删除" }));
    expect(answers).toHaveLength(2);
    await act(async () => { answers[0]!(); answers[1]!(); });

    expect(screen.queryByText("需要处理的通知")).not.toBeInTheDocument();
    // The count is a badge beside the filter's name, not written into it.
    const filter = screen.getByRole("button", { name: "只看未读" });
    expect(filter).toHaveTextContent("只看未读1");
    expect(filter.querySelector("[data-count-badge]")).toHaveTextContent("1");
    expect(screen.getByRole("button", { name: "全部标记已读" })).toBeInTheDocument();
  });

  it("fetches the next batch after the last notification on screen is deleted", async () => {
    // The page showed "no notifications" while the 51st still existed.
    const last = { ...unreadNotification, id: "n_49", title: "第 50 条通知", isRead: true };
    const next = { ...unreadNotification, id: "n_50", title: "第 51 条通知", isRead: true };
    vi.mocked(api.delete).mockResolvedValue(undefined);
    vi.mocked(api.get).mockResolvedValue({ notifications: [next], hasMore: false });
    const user = userEvent.setup();
    render(<NotificationListClient initialNotifications={[last]} initialHasMore initialUnreadCount={0} initialNow={INITIAL_NOW} />);
    await user.click(await openRowMenuItem(user, "删除"));
    await user.click(screen.getByRole("button", { name: "确认删除" }));
    expect(api.delete).toHaveBeenCalledWith("/api/notifications?id=n_49");

    expect(await screen.findByText("第 51 条通知")).toBeInTheDocument();
    expect(vi.mocked(api.get)).toHaveBeenCalledWith("/api/notifications?limit=50&cursorCreatedAt=2026-05-25T00%3A00%3A00.000Z&cursorId=n_49", { signal: expect.any(AbortSignal) });
  });

  it("says where notifications come from when there are none", () => {
    render(<NotificationListClient initialNotifications={[]} initialUnreadCount={0} initialNow={INITIAL_NOW} />);
    expect(screen.getByText("暂无通知")).toBeInTheDocument();
    expect(screen.getByText(/告警、待审批命令和任务结果/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看站内公告" })).toHaveAttribute("href", "/announcements");
    // No session gate here: no setup link is offered to an account that could not open it.
    expect(screen.queryByRole("link", { name: "设置告警规则" })).not.toBeInTheDocument();
  });
});

describe("NotificationListClient: opening a notification reads it", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.patch).mockResolvedValue({});
  });

  it("marks the notification read when “view” is followed, without waiting for the answer", async () => {
    const user = userEvent.setup();
    render(<NotificationListClient initialNotifications={[unreadNotification]} initialUnreadCount={1} initialNow={INITIAL_NOW} />);
    const link = screen.getByRole("link", { name: /查看/ });
    // jsdom does not navigate; the click is still the reader following the link.
    link.addEventListener("click", (event) => event.preventDefault());
    await user.click(link);

    expect(api.patch).toHaveBeenCalledWith("/api/notifications", { action: "markAsRead", notificationId: "n_1" }, { keepalive: true });
    expect(screen.queryByRole("button", { name: "标为已读" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("banner")).getByText("所有通知已读")).toBeInTheDocument();
  });

  it("sends nothing for a notification that was already read", async () => {
    const user = userEvent.setup();
    render(<NotificationListClient initialNotifications={[{ ...unreadNotification, isRead: true }]} initialUnreadCount={0} initialNow={INITIAL_NOW} />);
    const link = screen.getByRole("link", { name: /查看/ });
    link.addEventListener("click", (event) => event.preventDefault());
    await user.click(link);
    expect(api.patch).not.toHaveBeenCalled();
  });

  it("keeps the row read on screen even if the request fails (it is unread again on the next visit)", async () => {
    vi.mocked(api.patch).mockRejectedValue(new Error("offline"));
    const user = userEvent.setup();
    render(<NotificationListClient initialNotifications={[unreadNotification]} initialUnreadCount={1} initialNow={INITIAL_NOW} />);
    const link = screen.getByRole("link", { name: /查看/ });
    link.addEventListener("click", (event) => event.preventDefault());
    await user.click(link);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
