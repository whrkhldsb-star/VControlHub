// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { POST } from "@/app/api/backups/[id]/drill/route";
import { deleteBackupRecord } from "../record-actions";
import { pruneOldBackupRecordsNow } from "../service-runtime";
import { lockBackupReaderAdmission } from "../artifact-reader-claim";
import type { SessionPayload } from "@/lib/auth/session";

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
    await prisma.job.deleteMany({ where: { createdBy: userId } });
    await prisma.auditLog.deleteMany({ where: { actorId: userId } });
    await prisma.backupRecord.deleteMany({ where: { teamId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.team.deleteMany({ where: { id: teamId } });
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
});
