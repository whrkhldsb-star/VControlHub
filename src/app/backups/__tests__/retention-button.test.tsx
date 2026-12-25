import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({ mocks: { get: vi.fn(), post: vi.fn(), refresh: vi.fn() } }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/lib/http/api-client", () => ({ api: { get: mocks.get, post: mocks.post } }));

import { RetentionButton } from "../retention-button";

describe("RetentionButton", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.get.mockResolvedValue({ counts: { COMPLETED: 0, FAILED: 1, VOIDED: 2, PRUNING: 0 }, total: 3, bytes: 1024 });
    mocks.post.mockResolvedValue({ taskId: "job:1" });
  });

  it("says what will be deleted and waits for a second press before deleting backups", async () => {
    // It used to delete backup files and records on the first click (or an Enter in a number box).
    render(<RetentionButton />);
    fireEvent.change(screen.getAllByRole("spinbutton")[0]!, { target: { value: "7" } });
    fireEvent.change(screen.getAllByRole("spinbutton")[1]!, { target: { value: "0" } });

    fireEvent.click(screen.getByRole("button", { name: "预览清理" }));
    expect(mocks.get).toHaveBeenCalledWith("/api/backups/retention?olderThanDays=7&keepLatestPerType=0");
    expect(mocks.post).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent("已完成 0 条、失败 1 条、作废 2 条");
    expect(screen.getByRole("alert")).toHaveTextContent("1.0 KB");
    expect(screen.getByText(/超过 7 天/)).toHaveTextContent("最新 0 份");

    fireEvent.click(screen.getByRole("button", { name: "确认清理" }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith("/api/backups/retention", {
      olderThanDays: 7,
      keepLatestPerType: 0,
    }));
  });

  it("asks again when the settings change, and lets the operator back out", async () => {
    render(<RetentionButton />);
    fireEvent.click(screen.getByRole("button", { name: "预览清理" }));
    expect(await screen.findByRole("button", { name: "确认清理" })).toBeInTheDocument();

    fireEvent.change(screen.getAllByRole("spinbutton")[0]!, { target: { value: "3" } });
    expect(screen.queryByRole("button", { name: "确认清理" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "预览清理" }));
    fireEvent.click(await screen.findByRole("button", { name: /取消/ }));
    expect(screen.queryByRole("button", { name: "确认清理" })).not.toBeInTheDocument();
    expect(mocks.post).not.toHaveBeenCalled();
  });
});
