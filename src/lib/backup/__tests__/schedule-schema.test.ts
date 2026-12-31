import { describe, expect, it } from "vitest";

/**
 * Tests for the backup-schedule zod schemas.
 *
 * A PATCH is one change to one schedule: `backupSchedulePatchIntent` reads a body
 * carrying `toggleId` as the older toggle and one carrying `id` as an edit, and
 * refuses a body that would mean both (the toggle used to win silently).
 *
 * `retentionDays` is nullable-optional on purpose: `null` means "keep forever"
 * and absent means "don't change it". Collapsing them would make an unlimited
 * retention unreachable, the same class of bug already fixed in the ITSM config
 * and announcement expiry schemas.
 */
import { ValidationError } from "@/lib/errors";
import {
  backupSchedulePatchIntent,
  createBackupScheduleSchema,
  patchBackupScheduleSchema,
  toggleBackupScheduleSchema,
  updateBackupScheduleSchema,
} from "../schedule-schema";

const valid = { name: "nightly", cronExpression: "0 3 * * *", backupType: "FULL" as const };

describe("createBackupScheduleSchema", () => {
  it("allows explicit drill opt-in and opt-out without coercing text to a boolean", () => {
    expect(createBackupScheduleSchema.parse({ ...valid, drillAfterBackup: true }).drillAfterBackup).toBe(true);
    expect(patchBackupScheduleSchema.parse({ id: "s", drillAfterBackup: false }).drillAfterBackup).toBe(false);
    expect(createBackupScheduleSchema.safeParse({ ...valid, drillAfterBackup: "false" }).success).toBe(false);
  });

  it("accepts a minimal schedule and trims the text fields", () => {
    expect(createBackupScheduleSchema.parse({ ...valid, name: "  nightly  " })).toMatchObject({ name: "nightly" });
  });

  it("requires name, cron and backupType", () => {
    expect(createBackupScheduleSchema.safeParse({}).success).toBe(false);
    expect(createBackupScheduleSchema.safeParse({ ...valid, name: "  " }).success).toBe(false);
    expect(createBackupScheduleSchema.safeParse({ ...valid, cronExpression: " " }).success).toBe(false);
  });

  it.each(["DATABASE", "FILES", "FULL"])("accepts the %s backup type", (backupType) => {
    expect(createBackupScheduleSchema.safeParse({ ...valid, backupType }).success).toBe(true);
  });

  it.each(["database", "SNAPSHOT", "", "ALL"])("rejects the backup type %s", (backupType) => {
    expect(createBackupScheduleSchema.safeParse({ ...valid, backupType }).success).toBe(false);
  });

  it("accepts null retentionDays as 'keep forever'", () => {
    expect(createBackupScheduleSchema.parse({ ...valid, retentionDays: null }).retentionDays).toBeNull();
  });

  it("distinguishes an absent retentionDays from an explicit null", () => {
    expect(createBackupScheduleSchema.parse(valid)).not.toHaveProperty("retentionDays");
  });

  it("bounds retentionDays to 1..3650 and requires an integer", () => {
    expect(createBackupScheduleSchema.safeParse({ ...valid, retentionDays: 0 }).success).toBe(false);
    expect(createBackupScheduleSchema.safeParse({ ...valid, retentionDays: 3651 }).success).toBe(false);
    expect(createBackupScheduleSchema.safeParse({ ...valid, retentionDays: 7.5 }).success).toBe(false);
    expect(createBackupScheduleSchema.safeParse({ ...valid, retentionDays: 1 }).success).toBe(true);
    expect(createBackupScheduleSchema.safeParse({ ...valid, retentionDays: 3650 }).success).toBe(true);
  });

  it("enforces the name, cron and note length caps", () => {
    expect(createBackupScheduleSchema.safeParse({ ...valid, cronExpression: `${"*,".repeat(50)}* * * * *` }).success).toBe(false);
    expect(createBackupScheduleSchema.safeParse({ ...valid, name: "x".repeat(101) }).success).toBe(false);
    expect(createBackupScheduleSchema.safeParse({ ...valid, note: "n".repeat(501) }).success).toBe(false);
  });
});

describe("updateBackupScheduleSchema", () => {
  it("requires only the id, everything else optional", () => {
    expect(updateBackupScheduleSchema.parse({ id: "sch_1" })).toEqual({ id: "sch_1" });
  });

  it("rejects a missing or blank id", () => {
    expect(updateBackupScheduleSchema.safeParse({}).success).toBe(false);
    expect(updateBackupScheduleSchema.safeParse({ id: "  " }).success).toBe(false);
  });

  it.each(["ACTIVE", "PAUSED", "DISABLED"])("accepts the status %s", (status) => {
    expect(updateBackupScheduleSchema.safeParse({ id: "s", status }).success).toBe(true);
  });

  it("rejects an unknown status", () => {
    expect(updateBackupScheduleSchema.safeParse({ id: "s", status: "DELETED" }).success).toBe(false);
  });

  it("still applies the field constraints inherited from create", () => {
    expect(updateBackupScheduleSchema.safeParse({ id: "s", retentionDays: 9999 }).success).toBe(false);
    expect(updateBackupScheduleSchema.safeParse({ id: "s", backupType: "nope" }).success).toBe(false);
  });
});

describe("backupSchedulePatchIntent", () => {
  const intent = (body: unknown) => backupSchedulePatchIntent(patchBackupScheduleSchema.parse(body));

  it("reads a toggleId body as the older toggle", () => {
    expect(intent({ toggleId: "sch_1" })).toEqual({ kind: "toggle", id: "sch_1" });
    // The same schedule named twice is still that schedule.
    expect(intent({ toggleId: "sch_1", id: "sch_1" })).toEqual({ kind: "toggle", id: "sch_1" });
  });

  it("reads an id body as an edit, the target status included", () => {
    expect(intent({ id: "sch_1", status: "PAUSED" })).toEqual({ kind: "update", id: "sch_1", changes: { status: "PAUSED" } });
    expect(intent({ id: "sch_1", retentionDays: null })).toEqual({ kind: "update", id: "sch_1", changes: { retentionDays: null } });
  });

  it.each([
    { toggleId: "sch_1", id: "sch_2", status: "DISABLED" },
    { toggleId: "sch_1", status: "PAUSED" },
    { toggleId: "sch_1", retentionDays: null },
  ])("refuses a body that would mean a toggle and something else: %j", (body) => {
    expect(() => intent(body)).toThrow(ValidationError);
  });

  it("refuses a body naming no schedule", () => {
    expect(() => intent({})).toThrow(ValidationError);
    expect(() => intent({ status: "PAUSED" })).toThrow(ValidationError);
    expect(patchBackupScheduleSchema.safeParse({ toggleId: "  " }).success).toBe(false);
    expect(patchBackupScheduleSchema.safeParse({ id: "sch_1", status: "DELETED" }).success).toBe(false);
  });

  it("agrees with the standalone toggle schema", () => {
    expect(toggleBackupScheduleSchema.parse({ toggleId: " sch_1 " })).toEqual({ toggleId: "sch_1" });
  });
});
