/**
 * The full backups the host makes by itself: `vcontrolhub-backup.timer` runs `scripts/backup.mjs --full` every night,
 * which leaves `<app>_full_<day>_<time>.tar.gz` in the backup directory and no record in the database (it has to work
 * when the site does not). On an installation without schedules of its own they are the only backups there are.
 */
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { getBackupStorageRoot } from "./service-types";

const HOST_ARCHIVE = /_full_\d{8}_\d{6}\.tar\.gz$/;
/** The recovery upload leaves this beside an archive that has reached the storage outside. */
const OFFSITE_RECEIPT = ".offsite.json";

export type HostBackup = {
  completedAt: Date;
  fileSize: string;
  uploaded: boolean;
  /** Missed by its own rhythm: longer ago than twice the longest pause between the last few. */
  overdue: boolean;
};

export async function newestHostBackup(now = new Date(), root = getBackupStorageRoot(process.cwd())): Promise<HostBackup | null> {
  // A directory that is not there or not readable has none to show.
  const names = await readdir(root).catch(() => [] as string[]);
  const archives: { name: string; at: Date; size: number }[] = [];
  for (const name of names.filter((entry) => HOST_ARCHIVE.test(entry))) {
    const info = await lstat(join(root, name)).catch(() => null);
    if (info?.isFile()) archives.push({ name, at: info.mtime, size: info.size });
  }
  archives.sort((a, b) => b.at.getTime() - a.at.getTime());
  const newest = archives[0];
  if (!newest) return null;
  const pauses = archives.slice(0, 6).slice(1).map((older, index) => archives[index]!.at.getTime() - older.at.getTime());
  return {
    completedAt: newest.at,
    fileSize: String(newest.size),
    uploaded: names.includes(newest.name + OFFSITE_RECEIPT),
    overdue: pauses.length >= 2 && now.getTime() - newest.at.getTime() > 2 * Math.max(...pauses),
  };
}
