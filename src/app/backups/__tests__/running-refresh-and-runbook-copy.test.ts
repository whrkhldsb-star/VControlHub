import { describe, expect, it } from "vitest";
import { ACTIVE_BACKUP_STATUSES, isActiveBackupStatus } from "@/app/backups/backup-status";
import { buildRestoreRunbook } from "@/app/backups/restore-backup-button";

describe("active backup statuses", () => {
  it("keeps the page refreshing while a record is queued or running, and only then", () => {
    expect([...ACTIVE_BACKUP_STATUSES]).toEqual(["PENDING", "RUNNING"]);
    for (const status of ["COMPLETED", "FAILED", "VOIDED", "REJECTED"]) expect(isActiveBackupStatus(status)).toBe(false);
  });
});

describe("offline restore", () => {
  it("copies the offline restore runbook as one text", () => {
    expect(buildRestoreRunbook([
      { label: "Stop services", command: "systemctl stop vch" },
      { label: "Restore", command: "node scripts/restore.mjs backup.tar.gz" },
    ])).toBe("# 1. Stop services\nsystemctl stop vch\n\n# 2. Restore\nnode scripts/restore.mjs backup.tar.gz\n");
  });
});
