import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireApiPermissionMock,
  createBackupScheduleMock,
  listBackupSchedulesMock,
  toggleBackupScheduleMock,
  updateBackupScheduleMock,
  auditUserActionMock,
  latestScheduledBackupsMock,
} = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  createBackupScheduleMock: vi.fn(),
  listBackupSchedulesMock: vi.fn(),
  toggleBackupScheduleMock: vi.fn(),
  updateBackupScheduleMock: vi.fn(),
  auditUserActionMock: vi.fn(),
  latestScheduledBackupsMock: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: auditUserActionMock }));

vi.mock("@/lib/auth/require-api-permission", () => ({
  requireApiPermission: requireApiPermissionMock,
}));

vi.mock("@/lib/backup/schedule-service", () => ({
  createBackupSchedule: createBackupScheduleMock,
  listBackupSchedules: listBackupSchedulesMock,
  latestScheduledBackups: latestScheduledBackupsMock,
  toggleBackupSchedule: toggleBackupScheduleMock,
  updateBackupSchedule: updateBackupScheduleMock,
}));

vi.mock("@/lib/logging", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const route = await import("../route");

const session = { userId: "u1", username: "alice", roles: ["admin"] };

function jsonRequest(method: string, body: unknown) {
  return new Request("http://local/api/backup-schedules", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/backup-schedules", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireApiPermissionMock.mockResolvedValue({ session });
    listBackupSchedulesMock.mockResolvedValue([{ id: "s1", name: "Nightly DB" }]);
    createBackupScheduleMock.mockImplementation((input: { name: string; cronExpression: string; backupType: string; createdById?: string }) =>
      Promise.resolve({
        id: "s1",
        name: input.name,
        cronExpression: input.cronExpression,
        backupType: input.backupType,
        createdById: input.createdById ?? null,
      }),
    );
    toggleBackupScheduleMock.mockResolvedValue({ id: "s1", status: "PAUSED" });
    updateBackupScheduleMock.mockResolvedValue({ id: "s1" });
  });

  it("uses backup:read for GET", async () => {
    await route.GET(new Request("http://local/api/backup-schedules", { method: "GET" }));
    expect(requireApiPermissionMock).toHaveBeenCalledWith("backup:read");
  });

  it("[P3-10] gives each schedule the state of the newest backup it queued, a failure in one sentence", async () => {
    listBackupSchedulesMock.mockResolvedValueOnce([{ id: "sched_1", name: "nightly", lastResult: "Backup task bak_1 triggered (job job_1)" }]);
    latestScheduledBackupsMock.mockResolvedValueOnce(new Map([["sched_1", {
      id: "bak_1", scheduleId: "sched_1", status: "FAILED", fileSize: null, createdAt: new Date("2026-12-22T03:00:00Z"), completedAt: null,
      errorMessage: "pg_dump not found. Install PostgreSQL client tools or set PG_INSTALL_DIR.\n/usr/bin/env: pg_dump",
    }]]));
    const res = await route.GET(new Request("http://local/api/backup-schedules", { method: "GET" }));
    const [schedule] = (await res.json()).schedules;
    expect(latestScheduledBackupsMock).toHaveBeenCalledWith(["sched_1"], session);
    expect(schedule.lastBackup).toEqual({ id: "bak_1", status: "FAILED", fileSize: null, createdAt: "2026-12-22T03:00:00.000Z", completedAt: null, reason: "pg_dump not found." });
  });

  it("uses backup:create for POST", async () => {
    await route.POST(
      jsonRequest("POST", {
        name: "Nightly DB",
        cronExpression: "0 3 * * *",
        backupType: "DATABASE",
      }),
    );
    expect(requireApiPermissionMock).toHaveBeenCalledWith("backup:create");
  });

  it("creates a schedule with the session userId as createdById", async () => {
    const res = await route.POST(
      jsonRequest("POST", {
        name: "Nightly DB",
        cronExpression: "0 3 * * *",
        backupType: "DATABASE",
      }),
    );
    expect(res.status).toBe(201);
    expect(createBackupScheduleMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Nightly DB",
        cronExpression: "0 3 * * *",
        backupType: "DATABASE",
        createdById: "u1",
      }),
    );
  });

  it("rejects invalid backupType before reaching the service", async () => {
    const res = await route.POST(
      jsonRequest("POST", {
        name: "Bad type",
        cronExpression: "0 3 * * *",
        backupType: "WAL",
      }),
    );
    expect(res.status).toBe(400);
    expect(createBackupScheduleMock).not.toHaveBeenCalled();
  });

  it("rejects missing name before reaching the service", async () => {
    const res = await route.POST(
      jsonRequest("POST", {
        name: "",
        cronExpression: "0 3 * * *",
        backupType: "DATABASE",
      }),
    );
    expect(res.status).toBe(400);
    expect(createBackupScheduleMock).not.toHaveBeenCalled();
  });

  it("dispatches toggle when patch body has toggleId", async () => {
    const res = await route.PATCH(
      jsonRequest("PATCH", { toggleId: "s1" }),
    );
    expect(res.status).toBe(200);
    expect(toggleBackupScheduleMock).toHaveBeenCalledWith("s1", expect.objectContaining({ userId: "u1" }));
    expect(updateBackupScheduleMock).not.toHaveBeenCalled();
  });

  it("dispatches update when patch body has id", async () => {
    const res = await route.PATCH(
      jsonRequest("PATCH", { id: "s1", name: "Renamed" }),
    );
    expect(res.status).toBe(200);
    expect(updateBackupScheduleMock).toHaveBeenCalledWith("s1", { name: "Renamed" }, expect.objectContaining({ userId: "u1" }));
    expect(toggleBackupScheduleMock).not.toHaveBeenCalled();
  });

  it("rejects a patch with neither toggleId nor id", async () => {
    const res = await route.PATCH(
      jsonRequest("PATCH", { unknownField: "x" }),
    );
    expect(res.status).toBe(400);
  });

  it("pauses through the target status and audits which way it went", async () => {
    updateBackupScheduleMock.mockResolvedValueOnce({ id: "s1", status: "PAUSED", teamId: null });
    const res = await route.PATCH(jsonRequest("PATCH", { id: "s1", status: "PAUSED" }));
    expect(res.status).toBe(200);
    expect(updateBackupScheduleMock).toHaveBeenCalledWith("s1", { status: "PAUSED" }, expect.objectContaining({ userId: "u1" }));
    expect(auditUserActionMock).toHaveBeenCalledWith("u1", "backup-schedule.update",
      { scheduleId: "s1", mode: "patch", fields: ["status"], status: "PAUSED" }, undefined, null);
  });

  it.each([
    { toggleId: "s1", id: "s2" },
    { toggleId: "s1", status: "ACTIVE" },
    { toggleId: "s1", name: "Renamed" },
  ])("refuses a toggle that also names an edit or another schedule: %j", async (body) => {
    const res = await route.PATCH(jsonRequest("PATCH", body));
    expect(res.status).toBe(400);
    expect(toggleBackupScheduleMock).not.toHaveBeenCalled();
    expect(updateBackupScheduleMock).not.toHaveBeenCalled();
    expect(auditUserActionMock).not.toHaveBeenCalled();
  });
});
