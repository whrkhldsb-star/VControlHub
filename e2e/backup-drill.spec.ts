import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { test, expect, prisma, responseFor } from "./helpers/local-journey";
import { childPath } from "./helpers/test-database";

test("database backup and dry drill verify the exact artifact and preserve live data", async ({ lab }) => {
  test.setTimeout(240_000);
  const sentinel = await lab.team("sentinel"), user = await lab.actor(sentinel, "admin");
  const page = await lab.page(await lab.context(user), "/backups");
  await page.locator("#create-backup-type").selectOption("DATABASE");
  await page.locator("#create-backup-note").fill(lab.key);
  await page.getByRole("button", { name: /Create and execute/i }).click();
  const queued = page.getByTestId("backup-queued-notice").getByRole("link");
  await expect(queued).toHaveAttribute("href", /task=job%3A/);
  const createTask = new URL((await queued.getAttribute("href"))!, page.url()).searchParams.get("task")!;
  const lookup = () => prisma.backupRecord.findFirstOrThrow({ where: { note: lab.key, createdBy: user } });
  const { id } = await lookup();
  expect(await prisma.job.findUniqueOrThrow({ where: { id: createTask.slice(4) } })).toMatchObject({ createdBy: user, payload: { backupId: id } });
  lab.defer(async () => {
    const record = await lookup();
    if (record.filePath) await rm(childPath(lab.roots.backups, record.filePath), { force: true });
    await prisma.backupRecord.deleteMany({ where: { id } });
  });
  await expect.poll(async () => {
    const record = await lookup();
    if (record.status === "FAILED") throw Error(`Backup ${id} failed: ${record.errorMessage}`);
    return record.status;
  }, { timeout: 120_000, intervals: [500,1500,3000] }).toBe("COMPLETED");
  const backup = await lookup(), bytes = await readFile(childPath(lab.roots.backups, backup.filePath));
  expect(bytes.length).toBeGreaterThan(0);
  const digest = createHash("sha256").update(bytes).digest("hex");
  expect(digest).toBe(backup.checksumSha256);
  const marker = `${lab.key}-after-backup`;
  await prisma.team.update({ where: { id: sentinel }, data: { name: marker } });
  await page.reload();
  const row = page.locator("[data-list-row]").filter({ hasText: lab.key });
  const response = responseFor(page, `/api/backups/${id}/drill`, "POST");
  await row.getByRole("button", { name: /Run non-destructive restore drill/i }).click();
  const drill = await response;
  expect(drill.status()).toBe(202);
  const { jobId, taskId } = await drill.json();
  expect(taskId).toBe(`job:${jobId}`);
  // Refresh replaces the queued notice with the latest drill's permanent report link.
  const report = row.locator("[data-inset]").getByRole("link", { name: "View task report" });
  await expect(report).toHaveAttribute("href", `/operation-tasks?task=${encodeURIComponent(taskId)}`);
  await expect.poll(async () => {
    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    if (job.status === "FAILED") throw Error(`Drill failed: ${job.errorMessage}`);
    return job.status;
  }, { timeout: 90_000 }).toBe("COMPLETED");
  const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
  expect(job.payload).toMatchObject({ backupId: id });
  expect(job.result).toMatchObject({ drillReport: { id, safe: true, checksum: { matched: true, actual: digest }, checks: ["artifact", "sha256", "gzip", "database-format"].map(name => expect.objectContaining({ name, status: "passed" })) } });
  expect((await prisma.team.findUniqueOrThrow({ where: { id: sentinel } })).name).toBe(marker);
});
