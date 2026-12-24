import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { AnnouncementEditModal } from "../announcement-edit-modal";

vi.mock("@/lib/http/api-client", () => ({ api: { patch: vi.fn() } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const baseAnnouncement = {
  id: "ann-1",
  title: "维护公告",
  body: "今晚维护",
  level: "info",
  pinned: false,
  startsAt: "2026-05-30T00:00:00.000Z",
  expiresAt: null,
};

describe("AnnouncementEditModal", () => {
  beforeEach(() => {
    vi.mocked(api.patch).mockReset();
  });

  it("renders the i18n title '编辑公告' in zh locale", () => {
    render(
      <AnnouncementEditModal
        announcement={baseAnnouncement}
        onClose={() => {}}
        onSaved={() => {}}
      />,
      { locale: "zh" },
    );
    expect(screen.getByRole("heading", { name: "编辑公告", level: 2 })).toBeInTheDocument();
  });

  it("renders the i18n title 'Edit announcement' in en locale", () => {
    render(
      <AnnouncementEditModal
        announcement={baseAnnouncement}
        onClose={() => {}}
        onSaved={() => {}}
      />,
      { locale: "en" },
    );
    expect(screen.getByRole("heading", { name: "Edit announcement", level: 2 })).toBeInTheDocument();
  });

  it("PATCHes /api/announcements with the merged payload on save", async () => {
    const user = userEvent.setup();
    vi.mocked(api.patch).mockResolvedValueOnce({
      announcement: { ...baseAnnouncement, title: "新标题", body: "新内容" },
    });
    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(
      <AnnouncementEditModal
        announcement={baseAnnouncement}
        onClose={onClose}
        onSaved={onSaved}
      />,
    );

    await user.clear(screen.getByLabelText("标题"));
    await user.type(screen.getByLabelText("标题"), "新标题");
    await user.clear(screen.getByLabelText("内容"));
    await user.type(screen.getByLabelText("内容"), "新内容");

    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith("/api/announcements", {
        id: "ann-1",
        title: "新标题",
        content: "新内容",
        type: "info",
        pinned: false,
        published: true,
      });
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reads and shows its times on the platform's clock, wherever the browser is", async () => {
    vi.mocked(api.patch).mockResolvedValueOnce({ announcement: baseAnnouncement });
    render(<AnnouncementEditModal announcement={baseAnnouncement} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByLabelText("生效时间")).toHaveValue("2026-05-30T08:00");
    expect(screen.getAllByText("时间按 Asia/Shanghai 时区。")).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("失效时间（留空则长期有效）"), { target: { value: "2026-05-30T18:00" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/announcements", expect.objectContaining({ expiresAt: "2026-05-30T10:00:00.000Z" })));
    expect(vi.mocked(api.patch).mock.calls[0]![1]).not.toHaveProperty("startsAt");
  });
});
