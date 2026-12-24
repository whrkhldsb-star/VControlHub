import { describe, expect, it } from "vitest";

import { isSyncJobDue, isValidSyncSchedule, normalizeSyncSchedule } from "../schedule";
import { buildSyncReportView } from "../report";

describe("sync schedule", () => {
  it("normalizes manual to null", () => {
    expect(normalizeSyncSchedule("manual")).toBeNull();
    expect(normalizeSyncSchedule("every:1h")).toBe("every:1h");
  });

  it.each(["constructor", "__proto__", "toString", "*/2 * * * * *"])("rejects unsupported schedule %s at validation and dispatch", schedule => {
    expect(isValidSyncSchedule(schedule)).toBe(false);
    expect(isSyncJobDue({ schedule, status: "IDLE", lastSyncAt: null })).toBe(false);
  });

  it("validates presets and rejects garbage", () => {
    expect(isValidSyncSchedule("every:15m")).toBe(true);
    expect(isValidSyncSchedule("0 * * * *")).toBe(true);
    expect(isValidSyncSchedule("not a cron")).toBe(false);
  });

  it("a never-run cron job waits for its first occurrence after creation", () => {
    // Counting from 1970 made every new cron job run at once.
    const createdAt = new Date("2026-10-19T02:10:00Z"); // 10:10 Asia/Shanghai
    const daily3am = { schedule: "0 3 * * *", lastSyncAt: null, createdAt, status: "IDLE" };
    expect(isSyncJobDue({ ...daily3am, now: new Date("2026-10-19T02:11:00Z") })).toBe(false);
    expect(isSyncJobDue({ ...daily3am, now: new Date("2026-10-19T19:00:00Z") })).toBe(true); // 03:00 next day
  });

  it("due when never ran and scheduled", () => {
    expect(
      isSyncJobDue({ schedule: "every:1h", lastSyncAt: null, status: "IDLE" }),
    ).toBe(true);
  });

  it("not due when recently ran", () => {
    expect(
      isSyncJobDue({
        schedule: "every:1h",
        lastSyncAt: new Date(),
        status: "IDLE",
      }),
    ).toBe(false);
  });

  it("not due when running", () => {
    expect(
      isSyncJobDue({
        schedule: "every:15m",
        lastSyncAt: null,
        status: "RUNNING",
      }),
    ).toBe(false);
  });
});

describe("sync report", () => {
  it("says what becomes of a file both sides changed, for a two-way job only", () => {
    expect(buildSyncReportView({ syncType: "BIDIRECTIONAL", logs: [] }).conflictHints).not.toHaveLength(0);
    expect(buildSyncReportView({ syncType: "MIRROR", logs: [] }).conflictHints).toEqual([]);
  });
});
