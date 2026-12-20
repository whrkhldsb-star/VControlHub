import { describe, expect, it, vi, beforeEach } from "vitest";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { formatPowerShellCommand } from "../service-commands";
import { backupRunnerSpec, restoreRunnerSpec } from "../platform-runner";
import { offlineServiceCommands } from "../service-runtime";

/** Normalize Windows separators so POSIX-shaped regexes assert on both OSes. */
const toPosix = (value: string) => value.replaceAll("\\", "/");
/** Render a POSIX-shaped absolute path the way path.join would on this OS. */
const platformPath = (posixPath: string) =>
  process.platform === "win32" ? posixPath.replaceAll("/", "\\") : posixPath;

const { mockPrisma, runBackupCommandMock, statMock, createReadStreamMock } = vi.hoisted(() => ({
  mockPrisma: {
    user: { count: vi.fn() },
    backupRecord: { create: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    job: { count: vi.fn(async () => 0), findFirst: vi.fn(async () => null) },
    $transaction(work: (tx: unknown) => unknown) { return work(this); },
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn().mockResolvedValue(undefined),
  },
  runBackupCommandMock: vi.fn(),
  statMock: vi.fn(),
  createReadStreamMock: vi.fn(),
}));

vi.mock("../policy-summary", async importOriginal => ({
  ...await importOriginal<typeof import("../policy-summary")>(),
  getBackupPolicySummary: async () => ({ totalRecords: 0 }),
}));
vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/backup/command-runner", () => {
  const isMissingBackupBinaryError = (error: unknown) => {
    if (!error || typeof error !== "object") return false;
    return (error as { code?: unknown }).code === "ENOENT";
  };
  const backupCommandErrorMessage = (error: unknown) => {
    if (isMissingBackupBinaryError(error)) {
      return "bash is not installed or not in PATH. Please ask the administrator to install bash or fix PATH and retry.";
    }
    if (error instanceof Error) return error.message;
    return "Backup execution failed";
  };
  return {
    runBackupCommand: runBackupCommandMock,
    isMissingBackupBinaryError,
    backupCommandErrorMessage,
  };
});
vi.mock("node:fs/promises", () => ({ default: { stat: statMock }, stat: statMock }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    default: { ...actual, createReadStream: createReadStreamMock },
    createReadStream: createReadStreamMock,
  };
});

const {
  createBackupRecord,
  buildPortableBackupCommand,
  buildBackupRestoreCommand,
  resolveBackupPath,
  runBackupRecord,
  runExistingBackupRecord,
  updateBackupRecordStatus,
  voidBackupRecord,
  prepareBackupRecordRetry,
  abandonStalePendingBackupRecords,
  abandonStaleRunningBackupRecords,
  prepareOfflineRestore,
  listBackupRecords,
  getBackupRecord,
  formatBackupSize,
  summarizeBackupPolicy,
} = await import("../service");

describe("backup service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.user.count.mockResolvedValue(1);
    process.env.BACKUP_DIR = "/var/backups/vcontrolhub";
    let lastCreatedBackupRecord: any = null;
    mockPrisma.backupRecord.create.mockImplementation(async ({ data }: any) => {
      lastCreatedBackupRecord = { id: "bak1", ...data };
      return lastCreatedBackupRecord;
    });
    mockPrisma.backupRecord.findMany.mockResolvedValue([]);
    mockPrisma.backupRecord.findUnique.mockImplementation(async () => lastCreatedBackupRecord ?? { id: "bak1", type: "DATABASE", status: "COMPLETED", filePath: "backups/database.sql.gz", checksumSha256: "a92e0ec81286ff0f9ccf5982a22a83a0b70082446d5fd7af0eb9a3ceacd16c86" });
    mockPrisma.backupRecord.update.mockImplementation(async ({ data }: any) => ({ id: "bak1", ...data }));
    mockPrisma.backupRecord.updateMany.mockImplementation(async ({ data }: any) => {
      if (lastCreatedBackupRecord) {
        lastCreatedBackupRecord = { ...lastCreatedBackupRecord, ...data };
      }
      return { count: 1 };
    });
    mockPrisma.$executeRaw.mockResolvedValue(undefined);
    runBackupCommandMock.mockResolvedValue({ stdout: "ok", stderr: "" });
    statMock.mockResolvedValue({ size: 1234, isFile: () => true });
    createReadStreamMock.mockImplementation(() => Readable.from(["backup-content"]));
  });

  it("quotes the Windows working directory, executable and arguments as PowerShell literals", () => {
    const cmd = formatPowerShellCommand("C:/Control Hub", { file: "C:/Program Files/node.exe", args: ["scripts/restore.mjs", "files", "C:/Data/O'Brien/$archive.tar.gz"] }, true);
    expect(cmd).toContain("Set-Location -LiteralPath 'C:/Control Hub' -ErrorAction Stop");
    expect(cmd).toContain("$env:CONFIRM_RESTORE='1'");
    expect(cmd).toContain("& 'C:/Program Files/node.exe' 'scripts/restore.mjs' 'files' 'C:/Data/O''Brien/$archive.tar.gz'");
  });

  it("bounds backup list queries so backup history cannot hydrate unbounded rows", async () => {
    mockPrisma.backupRecord.findMany.mockResolvedValue([]);
    await listBackupRecords();
    expect(mockPrisma.backupRecord.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 500,
      include: { creator: { select: { username: true, displayName: true } } },
    });
  });

  it("scopes backup history and direct lookup to the active team", async () => {
    const session = { userId: "u1", roles: ["viewer"] as const, currentTeamId: "team-1" };
    mockPrisma.backupRecord.findFirst.mockResolvedValue({ id: "bak1" });
    mockPrisma.backupRecord.findMany.mockResolvedValue([]);
    await listBackupRecords(session as never);
    expect(mockPrisma.backupRecord.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { teamId: "team-1", team: { deletedAt: null } } }));
    await getBackupRecord("bak1", session as never);
    expect(mockPrisma.backupRecord.findFirst).toHaveBeenCalledWith({ where: { id: "bak1", teamId: "team-1", team: { deletedAt: null } } });
  });

  it("creates auditable backup records with portable relative paths", async () => {
    mockPrisma.backupRecord.create.mockImplementation(async ({ data }: any) => ({ id: "bak1", ...data }));
    const record = await createBackupRecord({ type: "DATABASE", createdBy: "u1", note: "manual" });

    expect(record.status).toBe("PENDING");
    expect(record.filePath).toMatch(/^backups\//);
    expect(record.filePath).not.toMatch(/^\/root\//);
  });

  it("persists the current team on newly created backup records", async () => {
    await createBackupRecord({ type: "DATABASE", createdBy: "u1", teamId: "team-1" });
    expect(mockPrisma.backupRecord.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ teamId: "team-1" }) }));
  });

  it("uses distinct archive paths for records created in the same millisecond", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-01T00:00:00Z"));
    const records = await Promise.all([createBackupRecord({ type: "FULL" }), createBackupRecord({ type: "FULL" })]);
    expect(records[0].filePath).not.toBe(records[1].filePath);
  });

  it.each(["revoked", null])("aborts queued work for owner %s before running any backup command", async (requestedBy) => {
    const record = { id: "bak", type: "FULL", updatedAt: new Date(0), status: "PENDING", createdBy: "old-owner" };
    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce(record);
    if (requestedBy) mockPrisma.user.count.mockResolvedValueOnce(0);
    await expect(runExistingBackupRecord({ id: record.id, requestedBy })).rejects.toThrow();
    if (requestedBy) expect(mockPrisma.user.count).toHaveBeenCalledWith({ where: {
      id: requestedBy, status: "ACTIVE", mustChangePassword: false, teamMembership: null, roles: { some: { role: { key: "admin" } } },
    } });
    expect(mockPrisma.backupRecord.updateMany).toHaveBeenCalledWith({
      where: { id: record.id, status: "PENDING", updatedAt: record.updatedAt },
      data: expect.objectContaining({ status: "FAILED" }),
    });
    expect(runBackupCommandMock).not.toHaveBeenCalled();
  });

  it("executes the requested backup command and records the real artifact size", async () => {
    const record = await runBackupRecord({ type: "FULL", createdBy: "u1", note: "before upgrade", projectRoot: "/opt/app" });
    const { file, script } = backupRunnerSpec();

    const call = runBackupCommandMock.mock.calls[0]![0] as { file: string; args: string[]; options: { cwd: string; env: Record<string, string> } };
    expect(call.file).toBe(file);
    expect(call.args[0]).toBe(script);
    expect(call.args).toContain("--full");
    // Windows path.join yields backslashes; normalize before the POSIX-shaped regex.
    expect(toPosix(call.args.at(-1) ?? "")).toMatch(/^\/var\/backups\/vcontrolhub\/backups\/full-.*\.tar\.gz$/);
    expect(call.options).toEqual(expect.objectContaining({ cwd: "/opt/app", env: expect.objectContaining({ APP_DIR: "/opt/app" }) }));
    expect(mockPrisma.backupRecord.updateMany).toHaveBeenCalledWith({
      where: { id: "bak1", jobId: null, status: "PENDING", filePath: expect.any(String), updatedAt: undefined },
      data: { status: "RUNNING", errorMessage: null },
    });
    expect(mockPrisma.backupRecord.update).toHaveBeenCalledWith({
      where: { id: "bak1", status: "RUNNING", filePath: expect.any(String) },
      data: expect.objectContaining({ status: "COMPLETED", fileSize: "1234", errorMessage: null, checksumSha256: expect.stringMatching(/^[a-f0-9]{64}$/) }),
    });
    expect(record.status).toBe("COMPLETED");
  });

  it("marks backup records failed when the real backup command fails", async () => {
    runBackupCommandMock.mockRejectedValueOnce(new Error("tar failed"));
    const { file, script } = backupRunnerSpec();

    const record = await runBackupRecord({ type: "FILES", createdBy: "u1", projectRoot: "/opt/app" });

    const call = runBackupCommandMock.mock.calls[0]![0] as { file: string; args: string[] };
    expect(call.file).toBe(file);
    expect(call.args[0]).toBe(script);
    expect(call.args).toContain("--files");
    if (process.platform !== "win32") {
      expect(toPosix(call.args.join(" "))).toMatch(/\/var\/backups\/vcontrolhub\/backups\/files-.*\.tar\.gz$/);
    }
    expect(record.status).toBe("FAILED");
    expect(record.errorMessage).toContain("tar failed");
    expect(statMock).not.toHaveBeenCalled();
  });

  it("builds backup commands that match each requested backup type", () => {
    const { script } = backupRunnerSpec();
    const databaseCommand = buildPortableBackupCommand({ projectRoot: "/opt/whrkhldsb", outputPath: "backups/db.dump", type: "DATABASE" });
    const filesCommand = buildPortableBackupCommand({ projectRoot: "/opt/whrkhldsb", outputPath: "backups/files.tar.gz", type: "FILES" });
    const fullCommand = buildPortableBackupCommand({ projectRoot: "/opt/whrkhldsb", outputPath: "backups/full.tar.gz", type: "FULL" });

    expect(databaseCommand).toContain(script);
    expect(databaseCommand).not.toContain("--files");
    expect(databaseCommand).not.toContain("--full");
    expect(filesCommand).toContain("--files");
    expect(fullCommand).toContain("--full");
    for (const command of [databaseCommand, filesCommand, fullCommand]) {
      // Absolute under BACKUP_DIR; the separator is the platform's (Windows CI runs this too).
      expect(command).toMatch(/backups[\\/]/);
      expect(command).not.toMatch(/PASSWORD|TOKEN|SECRET|PRIVATE_KEY/i);
    }
  });

  it("creates backup records with type-specific portable file extensions", async () => {
    mockPrisma.backupRecord.create.mockImplementation(async ({ data }: any) => ({ id: "bak1", ...data }));

    const db = await createBackupRecord({ type: "DATABASE", createdBy: "u1" });
    const files = await createBackupRecord({ type: "FILES", createdBy: "u1" });
    const full = await createBackupRecord({ type: "FULL", createdBy: "u1" });

    expect(db.filePath).toMatch(/^backups\/database-.*\.sql\.gz$/);
    expect(files.filePath).toMatch(/^backups\/files-.*\.tar\.gz$/);
    expect(full.filePath).toMatch(/^backups\/full-.*\.tar\.gz$/);
  });

  it("rejects non-portable backup paths before resolving them", () => {
    for (const unsafe of ["/tmp/app.dump", "../app.dump", "backups/../app.dump", "backups//app.dump", "backups/app\\evil.dump", "", "."]) {
      expect(() => resolveBackupPath("/opt/whrkhldsb", unsafe)).toThrow("备份路径必须是可移植的相对路径");
    }
    expect(toPosix(resolveBackupPath("/opt/whrkhldsb", "backups/app.dump"))).toBe("/var/backups/vcontrolhub/backups/app.dump");
  });

  it("updates status metadata without requiring callers to know prisma fields", async () => {
    const completedAt = new Date("2026-05-06T00:00:00.000Z");
    mockPrisma.backupRecord.update.mockImplementation(async ({ data }: any) => ({ id: "bak1", ...data }));

    const record = await updateBackupRecordStatus("bak1", { status: "COMPLETED", fileSize: 1234, completedAt });

    expect(record.status).toBe("COMPLETED");
    expect(record.fileSize).toBe("1234");
    expect(record.completedAt).toBe(completedAt);
    expect(mockPrisma.backupRecord.update).toHaveBeenCalledWith({ where: { id: "bak1" }, data: { status: "COMPLETED", fileSize: "1234", completedAt } });
  });

  it("marks stale pending or failed backup records void without deleting audit history", async () => {
    const current = { id: "bak-pending", type: "DATABASE", status: "PENDING", filePath: "backups/stale.sql.gz", errorMessage: null as string | null };
    mockPrisma.backupRecord.findUnique.mockImplementation(async () => current);
    mockPrisma.backupRecord.updateMany.mockImplementation(async ({ data }: any) => {
      Object.assign(current, data);
      return { count: 1 };
    });

    const record = await voidBackupRecord({ id: "bak-pending", reason: "stale queued record" });

    expect(record.status).toBe("VOIDED");
    expect(record.errorMessage).toMatch(/^Voided:/);
    expect(mockPrisma.backupRecord.updateMany).toHaveBeenCalledWith({
      where: { id: "bak-pending", status: { in: ["PENDING", "FAILED"] } },
      data: { status: "VOIDED", errorMessage: "Voided: stale queued record" },
    });
  });

  it("abandons orphan PENDING backups older than the timeout window", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: "stale-1" }, { id: "stale-2" }]);
    const result = await abandonStalePendingBackupRecords({ olderThanMs: 60_000, reason: "timeout" });
    expect(result).toEqual({ abandoned: 2, ids: ["stale-1", "stale-2"] });
    expect(mockPrisma.$queryRaw).toHaveBeenCalledWith(
      expect.any(Array), expect.any(Date), "backup.create", 50, "Voided: timeout", expect.any(Date),
    );
  });

  it("returns the RUNNING backups atomically failed by the orphan sweep", async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: "run-dead" }]);
    const result = await abandonStaleRunningBackupRecords({ reason: "worker died" });
    expect(result).toEqual({ abandoned: 1, ids: ["run-dead"] });
  });

  it("uses a stale threshold past the command limit (120 + 15 minutes by default)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-14T12:00:00Z"));
    try {
      mockPrisma.$queryRaw.mockResolvedValueOnce([]);
      await abandonStaleRunningBackupRecords();
      expect(mockPrisma.$queryRaw.mock.lastCall).toContainEqual(new Date(Date.now() - 135 * 60_000));
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses to void completed or running backup records", async () => {
    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce({ id: "bak-completed", type: "DATABASE", status: "COMPLETED", filePath: "backups/db.sql.gz" });
    await expect(voidBackupRecord({ id: "bak-completed", reason: "cleanup" })).rejects.toThrow("已完成的备份不能作废");

    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce({ id: "bak-running", type: "DATABASE", status: "RUNNING", filePath: "backups/db.sql.gz" });
    await expect(voidBackupRecord({ id: "bak-running", reason: "cleanup" })).rejects.toThrow("运行中的备份不能作废");
  });

  it("prepares failed backup records for retry without deleting audit history", async () => {
    const current = { id: "bak-failed", type: "DATABASE", status: "FAILED", filePath: "backups/failed.sql.gz", updatedAt: new Date(0), errorMessage: "readonly path" as string | null };
    mockPrisma.backupRecord.findUnique
      .mockResolvedValueOnce(current)
      .mockImplementation(async () => current);
    mockPrisma.backupRecord.updateMany.mockImplementation(async ({ data }: any) => {
      Object.assign(current, data);
      return { count: 1 };
    });

    const record = await prepareBackupRecordRetry({ id: "bak-failed" });

    expect(record.status).toBe("PENDING");
    expect(record.errorMessage).toBeNull();
    expect(mockPrisma.backupRecord.updateMany).toHaveBeenCalledWith({
      where: { id: "bak-failed", status: "FAILED", updatedAt: current.updatedAt },
      data: { status: "PENDING", errorMessage: null, filePath: expect.stringMatching(/\.sql\.gz$/) },
    });
    expect(record.filePath).not.toBe("backups/failed.sql.gz");
  });

  it("refuses unsafe backup retry states and paths", async () => {
    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce({ id: "bak-completed", type: "DATABASE", status: "COMPLETED", filePath: "backups/db.sql.gz" });
    await expect(prepareBackupRecordRetry({ id: "bak-completed" })).rejects.toThrow("已完成的备份不能重试");

    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce({ id: "bak-running", type: "DATABASE", status: "RUNNING", filePath: "backups/db.sql.gz" });
    await expect(prepareBackupRecordRetry({ id: "bak-running" })).rejects.toThrow("运行中的备份不能重试");

    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce({ id: "bak-pending", type: "DATABASE", status: "PENDING", filePath: "backups/db.sql.gz" });
    await expect(prepareBackupRecordRetry({ id: "bak-pending" })).rejects.toThrow("排队中的备份不能再次入队");

    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce({ id: "bak-bad-path", type: "DATABASE", status: "FAILED", filePath: "../db.sql.gz" });
    await expect(prepareBackupRecordRetry({ id: "bak-bad-path" })).rejects.toThrow("备份路径必须是可移植的相对路径");
  });

  it("builds restore commands that match the stored backup artifact type", () => {
    const { script: restoreScript } = restoreRunnerSpec();
    const databaseCommand = buildBackupRestoreCommand({ projectRoot: "/opt/whrkhldsb", backupPath: "backups/database.sql.gz", type: "DATABASE" });
    const filesCommand = buildBackupRestoreCommand({ projectRoot: "/opt/whrkhldsb", backupPath: "backups/files.tar.gz", type: "FILES" });
    const fullAllCommand = buildBackupRestoreCommand({ projectRoot: "/opt/whrkhldsb", backupPath: "backups/full.tar.gz", type: "FULL", component: "all" });
    const fullFilesOnlyCommand = buildBackupRestoreCommand({ projectRoot: "/opt/whrkhldsb", backupPath: "backups/full.tar.gz", type: "FULL", component: "files" });
    const fullDatabaseOnlyCommand = buildBackupRestoreCommand({ projectRoot: "/opt/whrkhldsb", backupPath: "backups/full.tar.gz", type: "FULL", component: "database" });

    if (process.platform === "win32") {
      // Node restore runner: scripts/restore.mjs <component> <path> [component] [root]
      expect(databaseCommand).toContain(`'${restoreScript}' 'database'`);
      expect(databaseCommand).toContain("backups/database.sql.gz");
      expect(filesCommand).toContain(`'${restoreScript}' 'files'`);
      expect(filesCommand).not.toContain("'database'");
      expect(fullAllCommand).toContain(`'${restoreScript}' 'full'`);
      expect(fullAllCommand).toContain("'all'");
      expect(fullFilesOnlyCommand).toContain("'files'");
      expect(fullDatabaseOnlyCommand).toContain("'database'");
    } else {
      expect(databaseCommand).toContain("scripts/restore-db.sh");
      expect(databaseCommand).toContain("backups/database.sql.gz");
      expect(filesCommand).toContain("scripts/restore-files.sh");
      expect(filesCommand).not.toContain("restore-db.sh");

      expect(fullAllCommand).toContain("scripts/restore-full.sh");
      expect(fullAllCommand).toContain("'all'");
      expect(fullFilesOnlyCommand).toContain("scripts/restore-full.sh");
      expect(fullFilesOnlyCommand).toContain("'files'");
      expect(fullDatabaseOnlyCommand).toContain("scripts/restore-full.sh");
      expect(fullDatabaseOnlyCommand).toContain("'database'");
    }

    for (const command of [databaseCommand, filesCommand, fullAllCommand, fullFilesOnlyCommand, fullDatabaseOnlyCommand]) {
      expect(command).not.toMatch(/DATABASE_URL=.*postgres|PASSWORD|TOKEN|SECRET|PRIVATE_KEY/i);
    }
  });

  it("prepares an offline restore plan only after verifying status and checksum, without running anything", async () => {
    const plan = await prepareOfflineRestore({ id: "bak1", projectRoot: "/opt/app" });

    expect(mockPrisma.backupRecord.findUnique).toHaveBeenCalledWith({ where: { id: "bak1" } });
    expect(statMock).toHaveBeenCalledWith(platformPath("/var/backups/vcontrolhub/backups/database.sql.gz"));
    expect(runBackupCommandMock).not.toHaveBeenCalled();
    expect(mockPrisma.backupRecord.create).not.toHaveBeenCalled();
    expect(plan).toMatchObject({ id: "bak1", type: "DATABASE", component: "database", checksumSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    if (process.platform !== "win32") {
      expect(plan.commands.stopServices).toContain("sudo systemctl stop vcontrolhub-next vcontrolhub-worker vcontrolhub-ssh-ws");
      expect(plan.commands.stopServices).toContain("sudo systemctl stop vcontrolhub-backup.timer");
      expect(plan.commands.stopServices).toContain("sudo systemctl stop vcontrolhub-backup.service");
      // The file the plan just verified, under BACKUP_DIR — not a path
      // relative to the app directory the command runs in.
      expect(plan.commands.restore).toBe("cd '/opt/app' && CONFIRM_RESTORE=1 bash scripts/restore-db.sh '/var/backups/vcontrolhub/backups/database.sql.gz'");
      // Under BACKUP_DIR too: a relative path was written under the app directory, where nothing lists or retains it.
      expect(plan.commands.safetySnapshot).toMatch(/^cd '\/opt\/app' && bash deploy\/backup\.sh '\/var\/backups\/vcontrolhub\/pre-restore-bak1-\d+\.sql\.gz'$/);
      expect(plan.commands.startServices).toContain("sudo systemctl start vcontrolhub-ssh-ws vcontrolhub-worker vcontrolhub-next");
      expect(plan.commands.startServices).toContain("sudo systemctl start vcontrolhub-backup.timer");
    }
  });

  it("uses the installation prefix for optional backup units and resumes the timer, not the oneshot", () => {
    const commands = offlineServiceCommands("tenant-console");
    expect(commands.stopServices).toMatch(/stop tenant-console-backup\.timer.*stop tenant-console-backup\.service.*stop tenant-console-next tenant-console-worker tenant-console-ssh-ws/);
    expect(commands.startServices).toMatch(/start tenant-console-ssh-ws tenant-console-worker tenant-console-next.*start tenant-console-backup\.timer/);
    expect(commands.startServices).not.toContain("backup.service");
    expect(() => offlineServiceCommands("unsafe prefix")).toThrow("Invalid restore service prefix");
  });

  it.each(["active", "inactive", "masked", "not-found"])("round-trips the %s timer without changing its enablement", (state) => {
    const { stopServices, startServices } = offlineServiceCommands("tenant");
    const sh = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "/bin/sh";
    const result = spawnSync(sh, ["-c", `set -eu
      systemctl() { case "$1" in is-active) [ "$timer" = active ];; show) echo loaded;; esac; }
      sudo() { shift; printf '%s\\n' "$*"; case "$*" in 'stop tenant-backup.timer') timer=inactive;; 'start tenant-backup.timer') timer=active;; esac; }
      timer=$1
      ${stopServices}
      [ "$timer" != active ]
      ${startServices}
      [ "$timer" = "$1" ]`, "sh", state], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toMatch(/enable|disable|mask|start tenant-backup\.service/);
    expect(result.stdout.includes("start tenant-backup.timer")).toBe(state === "active");
  });

  it("passes the explicitly configured account to the offline restore command", async () => {
    vi.stubEnv("APP_USER", "tenant's-account");
    vi.stubEnv("SERVICE_PREFIX", "tenant-console");
    try {
      const { commands } = await prepareOfflineRestore({ id: "bak1", projectRoot: "/opt/app" });
      if (process.platform === "win32") expect(commands.restore).toContain("$env:APP_USER='tenant''s-account'; ");
      else {
        expect(commands.restore).toContain("export SERVICE_PREFIX='tenant-console'");
        expect(commands.restore).toContain(`APP_USER='tenant'\\''s-account'`);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("plans a FULL restore for the chosen component with a matching safety snapshot", async () => {
    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce({ id: "bak-full", type: "FULL", status: "COMPLETED", filePath: "backups/full.tar.gz", checksumSha256: "a92e0ec81286ff0f9ccf5982a22a83a0b70082446d5fd7af0eb9a3ceacd16c86" });
    const plan = await prepareOfflineRestore({ id: "bak-full", projectRoot: "/opt/app", component: "files" });
    expect(plan.component).toBe("files");
    if (process.platform !== "win32") {
      expect(plan.commands.restore).toBe("cd '/opt/app' && CONFIRM_RESTORE=1 bash scripts/restore-full.sh '/var/backups/vcontrolhub/backups/full.tar.gz' 'files' '/opt/app'");
      expect(plan.commands.safetySnapshot).toContain("--files --restore-snapshot '/var/backups/vcontrolhub/pre-restore-bak-full-");
    }
  });

  it("refuses to plan a restore of an unusable backup", async () => {
    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce({ id: "bak3", type: "DATABASE", status: "FAILED", filePath: "backups/database.sql.gz" });
    await expect(prepareOfflineRestore({ id: "bak3", projectRoot: "/opt/app" })).rejects.toThrow("只有已完成的备份可以恢复");

    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce({ id: "bak4", type: "DATABASE", status: "COMPLETED", filePath: "../database.sql.gz" });
    await expect(prepareOfflineRestore({ id: "bak4", projectRoot: "/opt/app" })).rejects.toThrow("备份路径必须是可移植的相对路径");

    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce({ id: "bak5", type: "DATABASE", status: "COMPLETED", filePath: "backups/database.sql.gz", checksumSha256: null });
    await expect(prepareOfflineRestore({ id: "bak5", projectRoot: "/opt/app" })).rejects.toThrow("缺少校验和");

    mockPrisma.backupRecord.findUnique.mockResolvedValueOnce({ id: "bak6", type: "DATABASE", status: "COMPLETED", filePath: "backups/database.sql.gz", checksumSha256: "0".repeat(64) });
    await expect(prepareOfflineRestore({ id: "bak6", projectRoot: "/opt/app" })).rejects.toThrow("校验和验证失败");
    expect(runBackupCommandMock).not.toHaveBeenCalled();
  });

  it("says that the backup file is gone instead of failing with a raw ENOENT", async () => {
    // Removed from the backup directory by hand: the page showed a 500.
    statMock.mockRejectedValueOnce(Object.assign(new Error("ENOENT: no such file or directory, stat '/var/backups/x'"), { code: "ENOENT" }));
    await expect(prepareOfflineRestore({ id: "bak1", projectRoot: "/opt/app" })).rejects.toMatchObject({
      message: "磁盘上找不到备份产物文件",
      status: 422,
    });

    // Anything else about the file (EACCES, EIO) is not "missing" and stays as it is.
    statMock.mockRejectedValueOnce(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
    await expect(prepareOfflineRestore({ id: "bak1", projectRoot: "/opt/app" })).rejects.toThrow("EACCES");
  });

  it("summarizes backup policy capacity, type mix, retention hints, and failure reasons", () => {
    const summary = summarizeBackupPolicy([
      { id: "bak_summary_1", type: "DATABASE", status: "COMPLETED", filePath: "backups/db.sql.gz", fileSize: "1048576", createdAt: new Date("2026-04-01T00:00:00Z"), completedAt: new Date("2026-04-01T00:00:00Z") },
      { id: "bak_summary_2", type: "FILES", status: "COMPLETED", filePath: "backups/files.tar.gz", fileSize: 2 * 1024 * 1024, createdAt: new Date("2026-05-20T00:00:00Z"), completedAt: new Date("2026-05-20T00:00:00Z") },
      { id: "bak_summary_3", type: "FULL", status: "FAILED", filePath: "backups/full.tar.gz", fileSize: "999999", errorMessage: "readonly path", createdAt: new Date("2026-05-21T00:00:00Z") },
      { id: "bak_summary_4", type: "FILES", status: "FAILED", filePath: "backups/files-old.tar.gz", fileSize: null, errorMessage: "EACCES: permission denied", createdAt: new Date("2026-05-23T00:00:00Z") },
      { id: "bak_summary_5", type: "DATABASE", status: "FAILED", filePath: "backups/missing.sql.gz", fileSize: null, errorMessage: "No such file or directory", createdAt: new Date("2026-05-24T00:00:00Z") },
      { id: "bak_summary_6", type: "DATABASE", status: "RUNNING", fileSize: null, createdAt: new Date("2026-05-22T00:00:00Z") },
    ], new Date("2026-06-01T00:00:00Z"));

    expect(summary.totalRecords).toBe(6);
    expect(summary.completedRecords).toBe(2);
    expect(summary.failedRecords).toBe(3);
    expect(summary.runningRecords).toBe(1);
    expect(summary.totalCompletedSizeBytes).toBe(3 * 1024 * 1024);
    expect(summary.recordsOlderThan30Days).toBe(1);
    expect(summary.byType.DATABASE).toEqual({ count: 1, sizeBytes: 1024 * 1024 });
    expect(summary.byType.FILES).toEqual({ count: 1, sizeBytes: 2 * 1024 * 1024 });
    expect(summary.byType.FULL).toEqual({ count: 0, sizeBytes: 0 });
    expect(summary.failureSummary).toEqual([
      {
        category: "permission",
        count: 2,
        latestMessage: "EACCES: permission denied",
        latestRecordPath: "backups/files-old.tar.gz",
      },
      {
        category: "missing",
        count: 1,
        latestMessage: "No such file or directory",
        latestRecordPath: "backups/missing.sql.gz",
      },
    ]);
    expect(summary.largestCompleted).toEqual({ type: "FILES", filePath: "backups/files.tar.gz", sizeBytes: 2 * 1024 * 1024 });
  });

  it("formats backup sizes without rounding small artifacts down to 0 MB", () => {
    expect(formatBackupSize(null)).toBe("—");
    expect(formatBackupSize(0)).toBe("0 B");
    expect(formatBackupSize("512")).toBe("512 B");
    expect(formatBackupSize(1536)).toBe("1.5 KB");
    expect(formatBackupSize(2 * 1024 * 1024)).toBe("2.0 MB");
    expect(formatBackupSize(3 * 1024 * 1024 * 1024)).toBe("3.00 GB");
  });
});
