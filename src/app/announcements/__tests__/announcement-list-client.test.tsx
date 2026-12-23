import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { ToastProvider } from "@/components/toast-provider";
import { AnnouncementList } from "../announcement-list-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

vi.mock("@/lib/http/api-client", () => ({ api: { delete: vi.fn(), get: vi.fn() } }));

const announcements = [
  {
    id: "ann-1",
    title: "维护公告",
    body: "今晚维护",
    level: "info",
    pinned: false,
    startsAt: "2026-05-30T00:00:00.000Z",
    expiresAt: null,
  },
  {
    id: "ann-2",
    title: "功能上线",
    body: "新看板已发布",
    level: "success",
    pinned: false,
    startsAt: "2026-05-31T00:00:00.000Z",
    expiresAt: null,
  },
];

function renderList() {
  return render(
    <ToastProvider>
      <AnnouncementList items={announcements} canManage />
    </ToastProvider>,
  );
}

/** A row's actions open from its "⋯" button, named after the row. */
async function chooseRowAction(row: string, action: string) {
  await userEvent.click(screen.getByRole("button", { name: `${row} 的更多操作` }));
  await userEvent.click(await screen.findByRole("menuitem", { name: action }));
}

describe("AnnouncementList", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.delete).mockResolvedValue(undefined);
  });

  it("shows a visible label for announcement search and filters by label-based input", async () => {
    renderList();

    expect(screen.getByText("搜索公告")).toBeInTheDocument();
    const searchInput = screen.getByRole("searchbox", { name: "搜索公告" });

    await userEvent.type(searchInput, "看板");

    expect(screen.getByText("功能上线")).toBeInTheDocument();
    expect(screen.queryByText("维护公告")).not.toBeInTheDocument();
  });

  it.each([true, false])("loads older matches without showing the lookahead row twice (manage=%s)", async canManage => {
    const size = canManage ? 200 : 50;
    const items = Array.from({ length: size }, (_, i) => ({ ...announcements[0]!, id: String(i) }));
    const older = announcements[1]!;
    vi.mocked(api.get).mockResolvedValue({ announcements: [items[0], older], hasMore: false });
    render(<ToastProvider><AnnouncementList items={[...items, older]} canManage={canManage} /></ToastProvider>);
    await userEvent.type(screen.getByRole("searchbox"), "看板");
    expect(screen.queryByText(older.title)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "加载更早的公告" }));
    expect(api.get).toHaveBeenCalledWith(`/api/announcements?offset=${size}`);
    expect(await screen.findByText(older.title)).toBeInTheDocument();
    expect(screen.queryByText("加载更早的公告")).not.toBeInTheDocument();
  });

  it("uses an accessible confirmation dialog instead of native confirm before deleting", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    renderList();

    await chooseRowAction("维护公告", "删除");

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "删除公告" })).toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "取消" }));

    expect(screen.queryByRole("dialog", { name: "删除公告" })).not.toBeInTheDocument();
    expect(api.delete).not.toHaveBeenCalled();
  });

  it("deletes only after modal confirmation and shows success feedback", async () => {
    renderList();

    await chooseRowAction("维护公告", "删除");
    await userEvent.click(screen.getByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/announcements?id=ann-1"));
    expect(screen.queryByText("维护公告")).not.toBeInTheDocument();
    expect(screen.getByText("公告已删除")).toBeInTheDocument();
  });

  it("keeps the dialog open and displays API errors", async () => {
    vi.mocked(api.delete).mockRejectedValueOnce(new Error("没有权限"));
    renderList();

    await chooseRowAction("维护公告", "删除");
    await userEvent.click(screen.getByRole("button", { name: "确认删除" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("没有权限");
    expect(screen.getByRole("dialog", { name: "删除公告" })).toBeInTheDocument();
    expect(screen.getAllByText("维护公告").length).toBeGreaterThanOrEqual(1);
  });

  it("offers an administrator the first announcement, with nothing to search before it", async () => {
    const onCreate = vi.fn();
    render(
      <ToastProvider>
        <AnnouncementList items={[]} canManage onCreate={onCreate} />
      </ToastProvider>,
    );
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(screen.getByText("暂无公告")).toBeInTheDocument();
    expect(screen.getByText("公告生效后，所有登录账号都能在这里查看。仪表盘显示最近的公告，紧急公告还会显示在页面顶部。")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "发布公告" }));
    expect(onCreate).toHaveBeenCalledOnce();
  });

  it("tells a reader where announcements come from", () => {
    render(
      <ToastProvider>
        <AnnouncementList items={[]} canManage={false} />
      </ToastProvider>,
    );
    expect(screen.getByText("管理员发布的公告会显示在这里。")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("labels the level filter and says how many are shown", () => {
    renderList();
    expect(screen.getByLabelText("按级别过滤")).toHaveValue("ALL");
    expect(screen.getByText("2 条")).toBeInTheDocument();
  });
});
