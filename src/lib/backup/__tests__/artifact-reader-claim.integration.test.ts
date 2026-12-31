// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { POST } from "@/app/api/backups/[id]/drill/route";
import { deleteBackupRecord } from "../record-actions";
import { drillBackupRecord, pruneOldBackupRecordsNow } from "../service-runtime";
import { lockBackupArtifactReader, lockBackupReaderAdmission, tryLockBackupUpload } from "../artifact-reader-claim";
import type { SessionPayload } from "@/lib/auth/session";
import * as payload from "../../../../scripts/lib/backup-verify.mjs";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { backupArtifactKey } from "../service-crud";
import { latestBackupDrills } from "../drill-history";
import { requireJobForEvents } from "@/lib/job/event-access";

const teamId = randomUUID(), userId = randomUUID();
const session: SessionPayload = { userId, currentTeamId: teamId, roles: ["admin"], username: userId, mustChangePassword: false };
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: async () => ({ session }) }));
const drill = (id: string) => POST(new Request(`http://local/api/backups/${id}/drill`, { method: "POST" }), { params: Promise.resolve({ id }) });
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("backup reader admission (PostgreSQL)", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "reader-claim-")); vi.stubEnv("BACKUP_DIR", dir);
    await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "fixture" } });
  });
  afterAll(async () => {
    vi.unstubAllEnvs(); if (dir) await rm(dir, { recursive: true, force: true });
  });
  async function archive() {
    const id = randomUUID(), filePath = id + ".sql.gz", date = new Date("2020-01-01");
    await writeFile(join(dir, filePath), "reserved archive");
    return prisma.backupRecord.create({ data: { id, type: "DATABASE", teamId, status: "COMPLETED", createdAt: date, completedAt: date, filePath } });
  }
  it("does not claim an artifact while its reader arbitration lock is held; after a committed delete no drill is admitted", async () => {
    const record = await archive();
    await prisma.$transaction(async tx => {
      await lockBackupReaderAdmission(tx, record.id);
      await expect(deleteBackupRecord({ id: record.id, session })).rejects.toMatchObject({ status: 409 });
    });
    await deleteBackupRecord({ id: record.id, session });
    expect((await drill(record.id)).status).toBe(404);
    expect(await prisma.job.count({ where: { payload: { path: ["backupId"], equals: record.id } } })).toBe(0);
  });
  it("shares an archive between one upload and a running drill without blocking duplicate requests or allowing pruning", async () => {
    const record = await archive();
    const releaseUpload = await tryLockBackupUpload(record.id);
    expect(releaseUpload).not.toBeNull();
    try {
      await expect(deleteBackupRecord({ id: record.id, session })).rejects.toMatchObject({ status: 409 });
      const queued = await Promise.all([drill(record.id), drill(record.id)]);
      const results = await Promise.all(queued.map(response => response.json()));
      expect(results.map(item => item.deduped).sort()).toEqual([false, true]);
      const { jobId } = results[0];
      expect(results[1].jobId).toBe(jobId);
      await prisma.job.update({ where: { id: jobId }, data: { status: "RUNNING" } });
      const releaseReader = await lockBackupArtifactReader(record.id);
      try {
        expect(await tryLockBackupUpload(record.id)).toBeNull();
        expect(await (await drill(record.id)).json()).toMatchObject({ jobId, deduped: true });
      } finally { await releaseReader(); }
      await prisma.job.update({ where: { id: jobId }, data: { status: "COMPLETED" } });
    } finally { await releaseUpload?.(); }
    await deleteBackupRecord({ id: record.id, session });
  });
  it("shows the latest platform drill in customer view without opening other jobs or customer reports", async () => {
    const record = await archive();
    await prisma.backupRecord.update({ where: { id: record.id }, data: { teamId: null } });
    try {
      const { jobId } = await (await drill(record.id)).json();
      await expect(requireJobForEvents(jobId, session)).resolves.toMatchObject({ id: jobId });
      await expect(requireJobForEvents(jobId, { ...session, roles: ["operator"] })).rejects.toMatchObject({ status: 404 });
      const data = { createdBy: userId, payload: { backupId: record.id }, title: "test" };
      const other = await prisma.job.create({ data: { ...data, type: "backup.create" } });
      await expect(requireJobForEvents(other.id, session)).rejects.toMatchObject({ status: 404 });
      await prisma.job.update({ where: { id: jobId }, data: { status: "COMPLETED", createdAt: new Date(0) } });
      const latest = await prisma.job.create({ data: { ...data, type: "backup.drill", status: "FAILED", errorMessage: "missing" } });
      await prisma.job.create({ data: { ...data, type: "backup.drill", teamId } });
      expect((await latestBackupDrills([record.id])).get(record.id)).toMatchObject({ id: latest.id, status: "FAILED", errorMessage: "missing" });
    } finally {
      await prisma.backupRecord.delete({ where: { id: record.id } });
    }
  });

  it("an admitted drill pins the file through manual and retention claims until the job terminates", async () => {
    const record = await archive();
    expect((await drill(record.id)).status).toBe(202);
    const prune = () => pruneOldBackupRecordsNow({ teamId, olderThanDays: 1, keepLatestPerType: 0 });
    const [manual, retention] = await Promise.allSettled([deleteBackupRecord({ id: record.id, session }), prune()]);
    expect(manual).toMatchObject({ status: "rejected", reason: { status: 409 } });
    expect(retention).toMatchObject({ status: "fulfilled", value: { deletedRecords: 0 } });
    expect(await readFile(join(dir, record.filePath), "utf8")).toBe("reserved archive");
    await prisma.job.updateMany({ where: { createdBy: userId }, data: { status: "FAILED" } });
    expect((await prune()).deletedRecords).toBe(1);
  });

  it("a physical reader outliving its failed job pins the artifact through the second read", async () => {
    const record = await archive(), bytes = gzipSync("-- PostgreSQL database dump\n-- PostgreSQL database dump complete\n");
    await writeFile(join(dir, record.filePath), bytes);
    await prisma.backupRecord.update({ where: { id: record.id }, data: { checksumSha256: createHash("sha256").update(bytes).digest("hex") } });
    expect((await drill(record.id)).status).toBe(202);
    const lease = new AbortController();
    let proceed!: () => void, reading!: () => void;
    const stopped = new Promise<void>(resolve => { proceed = resolve; });
    const started = new Promise<void>(resolve => { reading = resolve; });
    const verify = payload.verifyBackupPayload;
    const seam = vi.spyOn(payload, "verifyBackupPayload").mockImplementationOnce(async (...args) => {
      reading(); await stopped;
      expect(args[2]?.signal).toBe(lease.signal);
      return verify(...args);
    });
    const run = drillBackupRecord({ id: record.id, session, signal: lease.signal });
    const outcome = run.then(() => null, error => error as Error);
    try {
      await Promise.race([started, run.then(() => { throw new Error("payload read did not start"); })]);
      await prisma.job.updateMany({ where: { createdBy: userId, payload: { path: ["backupId"], equals: record.id } }, data: { status: "FAILED" } });
      const prune = () => pruneOldBackupRecordsNow({ teamId, keepLatestPerType: 0, olderThanDays: 1 });
      await expect(deleteBackupRecord({ id: record.id, session })).rejects.toMatchObject({ status: 409 });
      expect((await prune()).deletedRecords).toBe(0);
      expect(await readFile(join(dir, record.filePath))).toEqual(bytes);
      lease.abort(new Error("expired drill")); proceed();
      expect(await outcome).toMatchObject({ message: "expired drill" });
      expect((await prune()).deletedRecords).toBe(1);
    } finally { proceed(); await outcome; seam.mockRestore(); }
  });

  it("rolls back the row deletion and leaves the artifact when retention loses its lease waiting for the path lock", async () => {
    const record = await archive();
    const release = await acquireAdvisoryLock("backup-retention-path", backupArtifactKey(record.filePath));
    const lease = new AbortController();
    const outcome = pruneOldBackupRecordsNow({ teamId, keepLatestPerType: 0, olderThanDays: 1, signal: lease.signal }).then(() => null, error => error as Error);
    try {
      await vi.waitFor(async () => expect(await prisma.backupRecord.findUnique({ where: { id: record.id } })).toMatchObject({ status: "PRUNING" }));
      lease.abort(new Error("expired retention"));
    } finally { await release(); }
    expect(await outcome).toMatchObject({ message: "expired retention" });
    expect(await readFile(join(dir, record.filePath), "utf8")).toBe("reserved archive");
    expect(await prisma.backupRecord.findUnique({ where: { id: record.id } })).toMatchObject({ status: "PRUNING" });
  });
});
