import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { OperationTaskListClient } from "../operation-task-list-client";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));

const metrics = {
  ready: 3, scheduled: 8, running: 7, expiredLease: 2, oldestReadyMs: 14_800,
  completedLastHour: 62, failedLastHour: 4,
  byType: [{ type: "alert.evaluate", pending: 11, running: 7, failed: 16 }],
};

describe("Background queue in the task center", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    window.history.replaceState({}, "", "/operation-tasks");
  });

  it("does not query the queue for a task reader without audit access", () => {
    render(<OperationTaskListClient initialTasks={[]} />);
    expect(screen.queryByText("后台任务队列")).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
  });

  it("distinguishes delayed work and recent failures, and links the job type to its tasks", async () => {
    vi.mocked(api.get).mockResolvedValue({ metrics });
    render(<OperationTaskListClient initialTasks={[]} canReadAudit />);
    expect(await screen.findByText("租约已过期 2")).toBeVisible();
    expect(api.get).toHaveBeenCalledWith("/api/jobs/backlog", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.getByText("等待执行 3 · 运行中 7 · 近 1 小时完成 62、失败 4")).toBeVisible();
    await userEvent.click(screen.getByText("后台任务队列"));
    expect(screen.getByText("尚未到执行时间 8")).toBeVisible();
    expect(screen.getByText(/最长已等待 14/)).toBeVisible();
    expect(screen.getByText("待执行 11 · 运行中 7 · 累计失败 16")).toBeVisible();
    expect(screen.getByRole("link", { name: "告警评估" })).toHaveAttribute("href", "/operation-tasks?type=alert.evaluate&sort=attention");
  });

  it("reports a stale snapshot, then clears its age and lease warning when refreshed", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ metrics }).mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce({ metrics: { ...metrics, expiredLease: 0, ready: 0, oldestReadyMs: null } });
    render(<OperationTaskListClient initialTasks={[]} canReadAudit />, { locale: "en" });
    await userEvent.click(await screen.findByText("Expired leases: 2"));
    await userEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
    expect(await screen.findByText("Queue refresh failed")).toBeVisible();
    expect(screen.getByText("Expired leases: 2")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Refresh queue" }));
    expect(await screen.findByText("Expired leases: 0")).toBeVisible();
    expect(screen.queryByText(/Longest wait|Queue refresh failed/)).toBeNull();
  });
});
