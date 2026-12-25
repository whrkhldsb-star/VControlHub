/**
 * What a backup record's status means for the page. Not a client module: the server page asks this to
 * decide whether the list has to keep itself current (backups-auto-refresh.tsx).
 */

/** A backup still being made: the record changes again without anyone touching the page. */
export const ACTIVE_BACKUP_STATUSES = ["PENDING", "RUNNING"] as const;

export function isActiveBackupStatus(status: string): boolean {
  return (ACTIVE_BACKUP_STATUSES as readonly string[]).includes(status);
}
