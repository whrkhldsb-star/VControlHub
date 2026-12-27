import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { t as translate } from "@/lib/i18n/translations";
import type { BackupHeadline } from "@/lib/backup/service";
import { BackupHeadlineNotice } from "../backup-headline";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn() } }));

const t = (key: string, vars?: Record<string, string | number>) => translate(key, "zh", vars);
const at = new Date("2026-12-22T21:27:00Z");
const latest = { id: "b1", type: "FULL", completedAt: at, fileSize: "48234567", offsite: "uploaded" as const };
const passedDrill = { id: "j1", backupId: "b1", status: "COMPLETED", time: new Date("2026-12-22T22:00:00Z"), errorMessage: null, result: { drillReport: { checks: [{ name: "sha256", status: "passed" }, { name: "archive-index", status: "passed" }] } } };
const fine: BackupHeadline = { latest, failedSince: null, late: null, hostOverdue: null, drill: passedDrill };

function show(headline: Partial<BackupHeadline>, { canCreate = true, canRestore = true } = {}) {
  renderWithI18n(<BackupHeadlineNotice headline={{ ...fine, ...headline }} t={t} locale="zh" canCreate={canCreate} canRestore={canRestore} />);
  return screen.getByRole("status");
}

describe("the line at the top of the backups page", () => {
  it("answers in one line when the backup is fresh, outside too, and its restore was rehearsed", () => {
    const line = show({});
    expect(line).toHaveAttribute("data-backup-headline", "success");
    expect(line).toHaveTextContent("最近一次成功的备份：完整备份 · 2026/12/23 05:27:00 · 46.0 MB · 异地副本已上传");
    expect(line).toHaveTextContent("上次恢复演练：2026/12/23 06:00:00 · 通过");
    expect(screen.getByRole("button", { name: "再演练一次" })).toBeEnabled();
  });

  it("says in the warning colour that a backup is older than its schedule promises", () => {
    const line = show({ late: { schedule: "每日完整备份", dueAt: new Date("2026-12-23T19:00:00Z") } });
    expect(line).toHaveAttribute("data-backup-headline", "warning");
    expect(line).toHaveTextContent("计划“每日完整备份”在 2026/12/24 03:00:00 该有的备份还没有成功。");
  });

  it("says in the warning colour that a backup failed since, and leads to it", () => {
    const line = show({ failedSince: { id: "b2", at: new Date("2026-12-23T19:05:00Z") }, late: { schedule: "每日完整备份", dueAt: new Date("2026-12-23T19:00:00Z") } });
    expect(line).toHaveAttribute("data-backup-headline", "warning");
    expect(line).toHaveTextContent("之后 2026/12/24 03:05:00 有一次备份失败。");
    expect(screen.getByRole("link", { name: "查看记录" })).toHaveAttribute("href", "/backups?record=b2#backup-b2");
    // The failure is why the schedule's backup is missing: said once.
    expect(line).not.toHaveTextContent("该有的备份还没有成功");
  });

  it("names the host's own backup, which cannot be rehearsed here, and says when it stopped coming", () => {
    const line = show({ latest: { ...latest, id: null, offsite: null }, drill: null });
    expect(line).toHaveTextContent("最近一次成功的备份：完整备份 · 2026/12/23 05:27:00 · 46.0 MB · 由主机的定时任务完成");
    expect(line).toHaveTextContent("要在这里演练恢复，请先用“创建并执行备份”做一份。");
    expect(line).toHaveAttribute("data-backup-headline", "info");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("warns when the host's own backup stopped coming", () => {
    const line = show({ latest: { ...latest, id: null, offsite: null }, hostOverdue: at });
    expect(line).toHaveAttribute("data-backup-headline", "warning");
    expect(line).toHaveTextContent("自 2026/12/23 05:27:00 之后没有再出现");
  });

  it("says in words that there is none yet, and what to do", () => {
    const line = show({ latest: null, drill: null, failedSince: { id: "b3", at } });
    expect(line).toHaveTextContent("最近一次备份在 2026/12/23 05:27:00 失败了。");
    expect(line).toHaveAttribute("data-backup-headline", "warning");
    expect(line).toHaveTextContent("还没有成功的备份");
    expect(line).toHaveTextContent("在下方“创建并执行备份”做一次，或在“定时备份”里设一个计划。");
    expect(line).toHaveTextContent("还没有演练过恢复。");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("tells a reader who cannot back up whom to ask", () => {
    expect(show({ latest: null, drill: null }, { canCreate: false, canRestore: false })).toHaveTextContent("请有备份权限的管理员做一次备份");
  });

  it("says a copy outside that has not arrived yet, and one that failed in the warning colour", () => {
    expect(show({ latest: { ...latest, offsite: "pending" } })).toHaveTextContent("46.0 MB · 异地副本还没上传");
    document.body.innerHTML = "";
    const failed = show({ latest: { ...latest, offsite: "failed" } });
    expect(failed).toHaveAttribute("data-backup-headline", "warning");
    expect(failed).toHaveTextContent("这份备份的异地副本上传失败");
  });

  it("offers a first rehearsal when there was none, and says one that did not pass", () => {
    show({ drill: null });
    expect(screen.getByText("还没有演练过恢复。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "演练一次恢复" })).toBeEnabled();
    document.body.innerHTML = "";
    const failed = show({ drill: { ...passedDrill, status: "FAILED", result: null } });
    expect(failed).toHaveAttribute("data-backup-headline", "warning");
    expect(failed).toHaveTextContent("上次恢复演练：2026/12/23 06:00:00 · 未通过");
    expect(screen.getByRole("button", { name: "再演练一次" })).toBeEnabled();
  });

  it("says a rehearsal that is running, without a second one to start", () => {
    show({ drill: { ...passedDrill, status: "RUNNING", result: null } });
    expect(screen.getByText(/恢复演练进行中（2026\/12\/23 06:00:00 开始）/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
