import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { screen, act, fireEvent } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { APP_TIME_ZONE, zonedDateTimeToDate } from "@/lib/datetime/time-zone";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { MigrationWizardPanel } from "../migration-wizard-panel";
import { ServerRecoveryPoints } from "../server-recovery-points";

const { loadOffsiteConfigMock, coverageMock, refresh } = vi.hoisted(() => ({
  refresh: vi.fn(),
  loadOffsiteConfigMock: vi.fn(),
  coverageMock: vi.fn(),
}));

vi.mock("@/lib/backup/coverage", () => ({ getLocalStorageBackupCoverage: coverageMock }));

vi.mock("@/lib/settings/offsite", () => ({ loadOffsiteConfig: loadOffsiteConfigMock }));

vi.mock("@/lib/auth/require-session", () => ({
  requireSession: vi.fn(async () => ({
    userId: "u1",
    username: "admin",
    roles: ["admin"],
    permissions: ["backup:read", "backup:create", "backup:restore"],
    mustChangePassword: false,
  })),
}));

vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn((_session, permission: string) => ["backup:read", "backup:create", "backup:restore"].includes(permission)),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
  usePathname: () => "/backups",
}));

vi.mock("@/lib/server/service", () => ({
  listServerProfiles: vi.fn(async () => [{ id: "srv_1", name: "主节点", enabled: true }]),
}));

vi.mock("@/lib/backup/service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/backup/service")>("@/lib/backup/service");
  return {
    ...actual,
    offsiteHistory: vi.fn(async () => ({ lastTest: null, verifiedAt: null, endpoint: "https://example.invalid" })),
    latestBackupDrills: vi.fn(async () => new Map([["bak-db", {
      id: "drill-1", status: "COMPLETED", time: new Date("2026-05-29T00:01:00Z"),
      result: { drillReport: { checks: ["artifact", "sha256", "gzip", "database-format"].map(name => ({ name, status: "passed" })) } },
    }]])),
    getBackupPolicySummary: vi.fn(),
    getBackupHeadline: vi.fn(async () => ({ latest: null, failedSince: null, late: null, drill: null })),
    listCompletedBackupOptions: vi.fn(async () => ({ backups: [
      { id: "bak-db", type: "DATABASE", filePath: "backups/database.sql.gz" },
      { id: "bak-files", type: "FILES", filePath: "backups/files.tar.gz" },
      { id: "bak-full", type: "FULL", filePath: "backups/full.tar.gz" },
    ], nextCursor: null })),
    listBackupRecords: vi.fn(async () => [
      {
        id: "bak-db",
        type: "DATABASE",
        status: "COMPLETED",
        filePath: "backups/database.sql.gz",
        createdAt: new Date("2026-05-29T00:00:00.000Z"),
        fileSize: String(1024 * 1024),
        completedAt: new Date("2026-05-29T00:00:00.000Z"),
        errorMessage: null,
        note: null,
        creator: { username: "admin", displayName: "Admin" },
      },
      {
        id: "bak-files",
        type: "FILES",
        status: "COMPLETED",
        filePath: "backups/files.tar.gz",
        createdAt: new Date("2026-05-29T00:00:00.000Z"),
        fileSize: String(2 * 1024 * 1024),
        completedAt: new Date("2026-05-29T00:00:00.000Z"),
        errorMessage: "[offsite-upload] UploadError: getaddrinfo ENOTFOUND backup.invalid",
        note: null,
        creator: { username: "admin", displayName: "Admin" },
      },
      {
        id: "bak-full",
        type: "FULL",
        status: "COMPLETED",
        filePath: "backups/full.tar.gz",
        createdAt: new Date("2026-05-29T00:00:00.000Z"),
        fileSize: String(3 * 1024 * 1024),
        completedAt: new Date("2026-05-29T00:00:00.000Z"),
        errorMessage: null,
        note: null,
        creator: { username: "admin", displayName: "Admin" },
      },
      {
        id: "bak-pending",
        type: "DATABASE",
        status: "PENDING",
        filePath: "backups/stale.sql.gz",
        createdAt: new Date("2026-05-30T00:00:00.000Z"),
        fileSize: null,
        completedAt: null,
        errorMessage: null,
        note: "历史排队记录",
        creator: { username: "admin", displayName: "Admin" },
      },
      {
        id: "bak-failed",
        type: "DATABASE",
        status: "FAILED",
        filePath: "backups/failed.sql.gz",
        createdAt: new Date("2026-05-31T00:00:00.000Z"),
        fileSize: null,
        completedAt: null,
        errorMessage: "readonly path",
        note: "失败记录",
        creator: { username: "admin", displayName: "Admin" },
      },
    ]),
  };
});

import BackupsPage from "../page";

describe("BackupsPage", () => {
  beforeEach(() => {
    loadOffsiteConfigMock.mockReset();
    loadOffsiteConfigMock.mockResolvedValue(null);
    coverageMock.mockReset();
    coverageMock.mockResolvedValue({ uncovered: [], fullOnly: [] });
  });

  it("checks recovery points on expansion and links the selected server to the exact record", async () => {
    const get = vi.spyOn(api, "get").mockResolvedValueOnce({ rows: [
      { id: "s/1", name: "Order DB", point: { recordId: "b/2", source: "local", size: "4096", backupType: "mysql", finished: "2026-05-22T10:20:00Z" } },
    ], hasMore: true }).mockResolvedValueOnce({ rows: [{ id: "s2", name: "Offline", incomplete: true }], hasMore: false });
    render(<ServerRecoveryPoints />);
    expect(get).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("服务器最近可用恢复点"));
    expect(await screen.findByRole("link", { name: "Order DB" })).toHaveAttribute("href", "/servers?serverId=s%2F1#vps-backup-record-b%2F2");
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(await screen.findByText("部分副本未能核实，请稍后刷新。")).toBeInTheDocument();
    expect(get).toHaveBeenLastCalledWith("/api/backups?view=recovery&page=2", expect.anything());
    get.mockRestore();
  });

  it("requires a new export choice when a refresh drops the selected later page", async () => {
    const first = { id: "first", type: "FULL", filePath: "first.tar.gz" };
    const earlier = { ...first, id: "earlier", filePath: "earlier.tar.gz" };
    const get = vi.spyOn(api, "get").mockResolvedValueOnce({ backups: [earlier], nextCursor: null });
    const panel = () => <MigrationWizardPanel completedBackups={[first]} nextCursor="first" canCreate />;
    const { rerender } = render(panel());
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    await screen.findByRole("option", { name: /earlier.tar.gz/ });
    expect(get).toHaveBeenCalledWith("/api/backups?view=completed&after=first");
    const select = screen.getByRole("combobox", { name: /选择已完成备份/ });
    fireEvent.change(select, { target: { value: "earlier" } });
    expect(select).toHaveValue("earlier");
    rerender(panel());
    expect(select).toHaveValue("");
    const button = screen.getByRole("button", { name: "导出迁移包" });
    expect(button).toBeDisabled();
    fireEvent.change(select, { target: { value: "first" } });
    expect(button).toBeEnabled();
    get.mockRestore();
  });

  it("[B9] says beside greyed restore and rehearsal buttons why they cannot be pressed, and once for the list which records can be voided", async () => {
    await act(async () => { render(await BackupsPage({})); });
    // Two unfinished records (pending, failed): each says why its restore and rehearsal are off, beside them.
    expect(screen.getAllByText(/^只有已完成的备份可以恢复或演练（这份：/)).toHaveLength(2);
    expect(screen.getByText("只有已完成的备份可以恢复或演练（这份：失败）。")).toBeInTheDocument();
    expect(screen.getAllByText("将历史等待中或失败记录标记为已作废，不删除备份审计记录。")).toHaveLength(1);
  });

  it("shows backup commands that match each recorded backup type", async () => {
    await act(async () => { render(await BackupsPage({})); });

    expect(screen.getByText("创建并执行备份")).toBeInTheDocument();
    expect(screen.getByText(/创建可审计备份记录并排入后台队列/)).toBeInTheDocument();
    expect(screen.queryByText(/提交后会立即在服务器执行对应的 deploy\/backup\.sh 模式/)).not.toBeInTheDocument();
    expect(screen.getAllByLabelText("备份类型")).toHaveLength(2);
    expect(screen.getAllByLabelText("备份类型")[0]).toHaveValue("DATABASE");
    expect(screen.getByLabelText("备份备注")).toHaveAttribute("placeholder", "例如：升级前备份");
    expect(screen.getByRole("button", { name: "创建并执行" })).toBeInTheDocument();
    expect(screen.getByText("保留策略清理").closest("details")).not.toHaveAttribute("open");
    expect(screen.getByText("迁移工具").closest("details")).not.toHaveAttribute("open");
    expect(screen.getByText("异地备份").closest("details")).not.toHaveAttribute("open");
    expect(screen.getByText("定时备份").closest("details")).not.toHaveAttribute("open");

    expect(screen.getByText("备份策略概览")).toBeInTheDocument();
    expect(screen.getByText("已用备份空间")).toBeInTheDocument();
    expect(screen.getByText("6.0 MB")).toBeInTheDocument();
    expect(screen.getByText("最大：完整备份 · 3.0 MB")).toBeInTheDocument();
    expect(screen.getByText("超过 30 天的备份")).toBeInTheDocument();
    expect(screen.getByText("完成已超过 30 天的备份，建议复核后清理")).toBeInTheDocument();
    expect(screen.getByText("最近演练 · 通过")).toBeInTheDocument();
    for (const label of ["文件可读", "SHA-256 摘要匹配", "压缩流完整", "数据库转储格式"]) {
      expect(screen.getByText(`${label} · 通过`)).toBeInTheDocument();
    }
    expect(screen.getByText(/未执行真实导入/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看任务报告" })).toHaveAttribute("href", "/operation-tasks?task=job%3Adrill-1");
    expect(screen.getAllByText("数据库备份").find((element) => element.tagName === "P")?.closest("div")).toHaveTextContent("1 个 · 1.0 MB");
    expect(screen.getAllByText("文件备份").find((element) => element.tagName === "P")?.closest("div")).toHaveTextContent("1 个 · 2.0 MB");
    expect(screen.getAllByText("完整备份").find((element) => element.tagName === "P")?.closest("div")).toHaveTextContent("1 个 · 3.0 MB");
    expect(screen.getByRole("heading", { name: "备份失败原因聚合" })).toBeInTheDocument();
    expect(screen.getByText(/汇总当前范围内所有备份的失败原因/)).toBeInTheDocument();
    expect(screen.getByText("失败记录：2")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /文件备份 · 本地完成 \/ 异地失败/ })).toBeVisible();
    expect(screen.getByText("本地完成 / 异地失败")).toBeVisible();
    expect(screen.getAllByText(/无法解析端点域名/)).toHaveLength(2);
    expect(screen.getByText("权限不足或路径只读")).toBeInTheDocument();
    expect(screen.getByText("最新记录：backups/failed.sql.gz")).toBeInTheDocument();
    expect(screen.getByText(/确认备份目录可写/)).toBeInTheDocument();
    expect(screen.getByText("readonly path")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "定时备份" })).toBeInTheDocument();
    expect(screen.getByText(/手动备份不会自动清理/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建备份计划" })).toBeInTheDocument();

    // Each record says how to make it again and how to restore it, with the file under the backup root as an absolute path.
    const shown = [...document.querySelectorAll("code")].map((code) => code.textContent ?? "");
    for (const args of [
      "'scripts/backup.mjs' '<root>database.sql.gz'", "'scripts/backup.mjs' '--files' '<root>files.tar.gz'", "'scripts/backup.mjs' '--full' '<root>full.tar.gz'",
      "'scripts/restore.mjs' 'database' '<root>database.sql.gz'", "'scripts/restore.mjs' 'files' '<root>files.tar.gz'", "'scripts/restore.mjs' 'full' '<root>full.tar.gz' 'all'",
    ]) {
      const [before, after] = args.split("<root>") as [string, string];
      expect(shown.some((line) => /^[^']*[/\\]backups[/\\]$/.test(line.split(before)[1]?.split(after)[0] ?? "")), args).toBe(true);
    }
    expect(screen.getAllByText("查看命令与高级信息")[0]?.closest("details")).not.toHaveAttribute("open");
    expect(screen.getAllByRole("button", { name: "恢复" })).toHaveLength(5);
    expect(screen.getAllByRole("button", { name: "标记作废" })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "重试备份" })).toBeInTheDocument();
    // Said once above the list (see the test before this one), not under each of the two records.
    expect(screen.getAllByText("将历史等待中或失败记录标记为已作废，不删除备份审计记录。")).toHaveLength(1);
  });

  it("says why a backup failed in the language of the page, in the summary and in its record", async () => {
    const { listBackupRecords } = await import("@/lib/backup/service");
    const records = await listBackupRecords();
    const failed = records.filter((record) => record.id === "bak-failed")
      .map((record) => ({ ...record, errorMessage: encodeStructuredMessage({ code: "backend.stored.backupTimeout", params: { minutes: 120 } }) }));
    vi.mocked(listBackupRecords).mockResolvedValueOnce(failed as typeof records);
    await act(async () => { render(await BackupsPage({})); });
    expect(screen.getAllByText(/备份在 120 分钟内没有完成，已被终止/)).toHaveLength(2);
    expect(document.body).not.toHaveTextContent("vch:msg");
  });

  it("says which local storage directories its backups do not hold", async () => {
    // The installer keeps file storage outside the application directory: a
    // files or full backup completed without one stored file, and nothing said so.
    await act(async () => { render(await BackupsPage({})); });
    expect(document.querySelector("[data-backup-coverage]")).toBeNull();

    coverageMock.mockResolvedValue({ uncovered: ["/var/lib/vcontrolhub/storage"], fullOnly: [] });
    document.body.innerHTML = "";
    await act(async () => { render(await BackupsPage({})); });
    const uncovered = document.querySelector('[data-backup-coverage="uncovered"]');
    expect(uncovered).toHaveTextContent("平台备份不包含本地存储中的文件");
    expect(uncovered).toHaveTextContent("/var/lib/vcontrolhub/storage");
    expect(uncovered).toHaveTextContent("BACKUP_EXTRA_PATHS_JSON");

    coverageMock.mockResolvedValue({ uncovered: [], fullOnly: ["/data/a", "/data/b", "/data/c", "/data/d"] });
    document.body.innerHTML = "";
    await act(async () => { render(await BackupsPage({})); });
    expect(document.querySelector('[data-backup-coverage="uncovered"]')).toBeNull();
    const fullOnly = document.querySelector('[data-backup-coverage="full-only"]');
    expect(fullOnly).toHaveTextContent("/data/a、/data/b、/data/c 等 4 个目录");
    expect(fullOnly).not.toHaveTextContent("/data/d");
  });

  it("still renders when the storage directories cannot be read", async () => {
    coverageMock.mockRejectedValue(new Error("database unavailable"));
    await act(async () => { render(await BackupsPage({})); });
    expect(screen.getByText("创建并执行备份")).toBeInTheDocument();
    expect(document.querySelector("[data-backup-coverage]")).toBeNull();
    expect(document.querySelector('[data-backup-coverage-error="true"]')).toBeInTheDocument();
  });

  it("refreshes while a visible backup or drill is active and stops after both finish", async () => {
    const { listBackupRecords, latestBackupDrills } = await import("@/lib/backup/service");
    const records = await listBackupRecords();
    const finished = records.filter(record => record.status === "COMPLETED");
    const drill = (await latestBackupDrills(["bak-db"])).get("bak-db")!;
    vi.useFakeTimers();
    refresh.mockClear();
    try {
      const { rerender } = render(await BackupsPage({}));
      vi.advanceTimersByTime(5_000);
      expect(refresh).toHaveBeenCalledTimes(1);
      vi.mocked(listBackupRecords).mockResolvedValueOnce(finished as typeof records);
      vi.mocked(latestBackupDrills).mockResolvedValueOnce(new Map([["bak-db", { ...drill, status: "RUNNING" }]]));
      rerender(await BackupsPage({}));
      vi.advanceTimersByTime(5_000);
      expect(refresh).toHaveBeenCalledTimes(2);
      vi.mocked(listBackupRecords).mockResolvedValueOnce(finished as typeof records);
      rerender(await BackupsPage({}));
      vi.advanceTimersByTime(5_000);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the next daily catch-up in the scheduler's time zone after today's window", async () => {
    loadOffsiteConfigMock.mockResolvedValueOnce({ enabled: true, provider: "minio", dailyWindowHour: 4, retentionDays: 14 });
    vi.setSystemTime(zonedDateTimeToDate("2026-05-29T05:15"));
    try {
      render(await BackupsPage({}));
      expect(screen.getByText(/每日补传窗口/)).toHaveTextContent(`04:00（${APP_TIME_ZONE}）`);
      expect(screen.getByText(/下次补传/)).toHaveTextContent("2026/05/30 04:00");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows an explicit error when the offsite configuration cannot be loaded", async () => {
    loadOffsiteConfigMock.mockRejectedValueOnce(new Error("settings unavailable"));

    await act(async () => { render(await BackupsPage({})); });

    expect(screen.getByText(/异地备份配置加载失败/).closest('[role="alert"]')).toBeInTheDocument();
    expect(screen.queryByText("尚未测试连通性")).not.toBeInTheDocument();
  });

  it("labels the selected inventory and identifies the platform-only cleanup scope", async () => {
    const { requireSession } = await import("@/lib/auth/require-session");
    const { listBackupRecords } = await import("@/lib/backup/service");
    vi.mocked(requireSession).mockResolvedValueOnce({
      userId: "u1",
      username: "admin",
      roles: ["admin"],
      permissions: ["backup:read", "backup:create", "backup:restore", "team:manage"],
      currentTeamId: "team-a",
      mustChangePassword: false,
    });
    vi.mocked(listBackupRecords).mockClear().mockResolvedValueOnce([] as never);

    await act(async () => { render(await BackupsPage({})); });

    expect(listBackupRecords).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ currentTeamId: "team-a" }), 21, 0);
    expect(screen.getByText(/平台及当前客户（所有分页）/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "预览清理", hidden: true })).toBeEnabled();
    expect(screen.getByText(/仅清理平台自有备份/)).toBeInTheDocument();
  });
});
