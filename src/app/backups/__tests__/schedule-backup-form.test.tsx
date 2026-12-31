import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { ScheduleBackupForm } from "../schedule-backup-form";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const schedulesResponse = {
    schedules: [
      {
        id: "sched_1",
        name: "每日数据库备份",
        cronExpression: "0 3 * * *",
        backupType: "DATABASE",
        note: null,
        retentionDays: null,
        status: "ACTIVE",
        lastRunAt: null,
        nextRunAt: "2026-01-02T03:00:00.000Z",
        lastResult: null,
        runCount: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
};

describe("ScheduleBackupForm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("surfaces list load failures instead of showing empty state", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error("调度器不可用"));

    renderWithI18n(<ScheduleBackupForm />, { locale: "zh" });

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("调度器不可用"));
    expect(screen.queryByText("暂无备份计划")).not.toBeInTheDocument();
  });

  it("updates only the edited schedule fields, clears retention and preserves the new-schedule draft", async () => {
    const user = userEvent.setup();
    const existing = { ...schedulesResponse.schedules[0]!, retentionDays: 14, status: "PAUSED", nextRunAt: null };
    vi.mocked(api.get).mockResolvedValueOnce({ schedules: [existing] }).mockResolvedValueOnce(schedulesResponse);
    vi.mocked(api.patch).mockResolvedValueOnce({});
    renderWithI18n(<ScheduleBackupForm />, { locale: "zh" });
    await user.type(screen.getByLabelText("计划名称"), "另一项计划");
    await user.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByLabelText("计划名称")).toHaveValue(existing.name);
    await user.clear(dialog.getByRole("spinbutton"));
    await user.click(dialog.getByRole("checkbox", { name: /自动演练/ }));
    await user.click(dialog.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/backup-schedules", { id: existing.id, retentionDays: null, drillAfterBackup: true }));
    expect(screen.getByLabelText("计划名称")).toHaveValue("另一项计划");
  });

  it("surfaces toggle failures instead of silently swallowing them", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce(schedulesResponse);
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("调度器不可用"));

    renderWithI18n(<ScheduleBackupForm />, { locale: "zh" });

    await user.click(await screen.findByRole("button", { name: "暂停" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("调度器不可用"));
  });

  it("pauses and resumes by the status the button names, never a flip", async () => {
    // A flip sent twice (a lost answer, a page that is behind) undid the pause it had just made.
    const user = userEvent.setup();
    const paused = { ...schedulesResponse.schedules[0]!, id: "sched_2", name: "每周完整备份", status: "PAUSED", nextRunAt: null };
    vi.mocked(api.get).mockResolvedValue({ schedules: [schedulesResponse.schedules[0]!, paused] });
    vi.mocked(api.patch).mockResolvedValue({});
    renderWithI18n(<ScheduleBackupForm />, { locale: "zh" });

    const row = async (name: string) => (await screen.findByText(name)).closest("div.px-4") as HTMLElement;
    await user.click(within(await row("每日数据库备份")).getByRole("button", { name: "暂停" }));
    await waitFor(() => expect(api.patch).toHaveBeenLastCalledWith("/api/backup-schedules", { id: "sched_1", status: "PAUSED" }));
    await user.click(within(await row("每周完整备份")).getByRole("button", { name: "恢复" }));
    await waitFor(() => expect(api.patch).toHaveBeenLastCalledWith("/api/backup-schedules", { id: "sched_2", status: "ACTIVE" }));
    expect(JSON.stringify(vi.mocked(api.patch).mock.calls)).not.toContain("toggleId");
  });

  it("names the schedule's field and offers what the button will do to each schedule", async () => {
    // The name was labelled "备份记录", and the button read "暂停/恢复" whatever the schedule's state.
    const paused = { ...schedulesResponse.schedules[0]!, id: "sched_2", name: "每周完整备份", status: "PAUSED", nextRunAt: null };
    vi.mocked(api.get).mockResolvedValueOnce({ schedules: [schedulesResponse.schedules[0]!, paused] });

    renderWithI18n(<ScheduleBackupForm />, { locale: "zh" });

    expect(screen.getByLabelText("计划名称")).toHaveAttribute("id", "schedule-backup-name");
    const row = async (name: string) => (await screen.findByText(name)).closest("div.px-4") as HTMLElement;
    expect(within(await row("每日数据库备份")).getByRole("button", { name: "暂停" })).toBeEnabled();
    expect(within(await row("每周完整备份")).getByRole("button", { name: "恢复" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "暂停/恢复" })).toBeNull();
  });

  it("keeps the delete dialog open and shows an error when delete fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValueOnce(schedulesResponse);
    vi.mocked(api.delete).mockRejectedValueOnce(new Error("删除失败：仍有运行中的任务"));

    renderWithI18n(<ScheduleBackupForm />, { locale: "zh" });

    await screen.findByText("每日数据库备份");
    await user.click(screen.getAllByRole("button", { name: "删除" }).at(-1)! as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "删除备份计划" });
    await user.click(within(dialog).getByRole("button", { name: "确认删除" }));

    // In the dialog that asked, not under the form behind it.
    expect(await within(dialog).findByText("删除失败：仍有运行中的任务")).toBeVisible();
    expect(screen.getByRole("dialog", { name: "删除备份计划" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "确认删除" })).toBeEnabled();

    // Cancelled and asked again: the earlier failure is not shown for the new question.
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    await user.click(screen.getAllByRole("button", { name: "删除" }).at(-1)! as HTMLElement);
    expect(within(await screen.findByRole("dialog", { name: "删除备份计划" })).queryByText("删除失败：仍有运行中的任务")).toBeNull();
  });
});

describe("ScheduleBackupForm tells the truth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("[P3-10] says an impossible cron expression is not one, and drops the sentence once it is corrected", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValue({ schedules: [] });
    renderWithI18n(<ScheduleBackupForm />, { locale: "zh" });
    const cron = await screen.findByLabelText("Cron 表达式");
    await user.clear(cron);
    await user.type(cron, "99 99 * * *");
    expect(screen.getByText(/不是有效的 Cron 表达式/)).toBeVisible();
    expect(screen.queryByText(/99:99/)).toBeNull();
    expect(cron).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "创建备份计划" })).toBeDisabled();
    await user.clear(cron);
    await user.type(cron, "30 2 * * *");
    expect(screen.queryByText(/不是有效的 Cron 表达式/)).toBeNull();
    expect(screen.getByText(/每天 2:30/)).toBeVisible();
    expect(screen.getByRole("button", { name: "创建备份计划" })).toBeEnabled();
  });

  it.each([
    [{ status: "FAILED", reason: "tar.exe exited with code 2: tar (child): Cannot connect to E: resolve failed" }, /失败：tar\.exe exited with code 2/],
    [{ status: "COMPLETED", fileSize: "2048", reason: null }, /已完成，2.0 KB/],
    [{ status: "PENDING", reason: null }, /等待执行/],
  ])("[P3-10] shows how the last backup of a schedule ended and leads to it (%o)", async (backup, state) => {
    vi.mocked(api.get).mockResolvedValue({ schedules: [{ ...schedulesResponse.schedules[0]!, lastResult: "已触发备份 bak_1（任务 job_1）",
      lastBackup: { id: "bak_1", fileSize: null, createdAt: "2026-01-02T03:00:00.000Z", completedAt: null, ...backup } }] });
    renderWithI18n(<ScheduleBackupForm />, { locale: "zh" });
    const line = await screen.findByTestId("schedule-last-backup");
    expect(line).toHaveTextContent(state);
    expect(within(line).getByRole("link", { name: "查看这条备份" })).toHaveAttribute("href", "/backups?record=bak_1#backup-bak_1");
    // Not only that one was queued.
    expect(screen.queryByText(/已触发备份/)).toBeNull();
  });
});
