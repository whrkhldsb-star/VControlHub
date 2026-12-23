import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newestHostBackup } from "../host-archives";

/** The archives the host's nightly timer leaves in the backup directory. */
describe("the host's own full backups", () => {
  const now = new Date("2026-12-23T10:00:00Z");
  let root = "";
  const put = async (name: string, hoursAgo: number, bytes = 10) => {
    const at = new Date(now.getTime() - hoursAgo * 3_600_000);
    await writeFile(join(root, name), "x".repeat(bytes));
    await utimes(join(root, name), at, at);
  };
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "vch-host-backup-")); });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("finds the newest among other files, and whether it has reached the storage outside", async () => {
    await put("VControlHub_full_20261222_033016.tar.gz", 30);
    await put("VControlHub_full_20261223_034406.tar.gz", 6, 25);
    await put("VControlHub_full_20261223_034406.tar.gz.offsite.json", 5);
    await put("pre-migrate-20261223T075745Z.sql.gz", 2);
    await put("VControlHub_full_20261223_090000.tar.gz.partial-1", 1);
    expect(await newestHostBackup(now, root)).toMatchObject({ completedAt: new Date("2026-12-23T04:00:00Z"), fileSize: "25", uploaded: true, overdue: false });
  });

  it("is overdue by its own rhythm: a weekly one is not late after three days, a nightly one is", async () => {
    for (const days of [3, 10, 17]) await put(`Hub_full_202612${String(23 - days).padStart(2, "0")}_030000.tar.gz`, days * 24);
    expect(await newestHostBackup(now, root)).toMatchObject({ overdue: false });
    for (const days of [4, 5, 6, 7, 8]) await put(`Hub_full_202611${String(23 - days).padStart(2, "0")}_030000.tar.gz`, days * 24);
    expect(await newestHostBackup(now, root)).toMatchObject({ overdue: true });
  });

  it("has none where the directory is missing or holds no archive of the timer", async () => {
    expect(await newestHostBackup(now, join(root, "missing"))).toBeNull();
    await put("full-20261223.tar.gz", 1);
    expect(await newestHostBackup(now, root)).toBeNull();
  });
});
