// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { DELETE as deleteBackup, POST as createBackup, GET as download } from "@/app/api/backups/route";
import { POST as restore } from "@/app/api/backups/[id]/restore/route";
import { POST as drill } from "@/app/api/backups/[id]/drill/route";
import { POST as retry } from "@/app/api/backups/[id]/retry/route";
import { POST as voidBackup } from "@/app/api/backups/[id]/void/route";
import { PATCH as patchSchedule, POST as createSchedule } from "@/app/api/backup-schedules/route";
import { DELETE as deleteSchedule } from "@/app/api/backup-schedules/[id]/route";
import { dispatchDueSchedule } from "../schedule-service";
import { resolveBackupPath } from "../service-types";

const owner = randomUUID(), userId = randomUUID();
const session: SessionPayload = { userId, username: userId, currentTeamId: null, roles: ["admin"], mustChangePassword: false };
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: async () => ({ session }) }));
const req = (path: string, method: string, body?: object) => new Request("http://local/api/" + path, { method,
  ...(body && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("legacy backup ownership in audit", () => {
  let root: string;
  const scheduleData = { name: "daily", cronExpression: "0 3 * * *", backupType: "DATABASE" };
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "legacy-audit-")); vi.stubEnv("BACKUP_DIR", root);
    await prisma.team.create({ data: { id: owner, name: owner, slug: owner } });
    const role = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "admin" }, update: {} });
    await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "test", mustChangePassword: false, status: "ACTIVE", roles: { create: { roleId: role.id } } } });
  });
  afterAll(async () => {
    await prisma.job.deleteMany({ where: { createdBy: userId } }); await prisma.auditLog.deleteMany({ where: { actorId: userId } });
    await prisma.backupRecord.deleteMany({ where: { createdBy: userId } }); await prisma.backupSchedule.deleteMany({ where: { createdById: userId } });
    await prisma.team.deleteMany({ where: { id: owner } }); await prisma.user.deleteMany({ where: { id: userId } });
    vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true });
  });
  it("attributes an adopted schedule, its archive, and every follow-up to the customer's id", async () => {
    const schedule = await prisma.backupSchedule.create({ data: { ...scheduleData, teamId: owner, nextRunAt: new Date(0) } });
    expect((await patchSchedule(req("backup-schedules", "PATCH", { id: schedule.id, claimOwnership: true }))).status).toBe(200);
    const adopted = await prisma.backupSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
    const run = await dispatchDueSchedule(adopted); expect(run).toBeTruthy();
    const archive = await prisma.backupRecord.findUniqueOrThrow({ where: { id: run!.backupRecordId } });
    expect(archive.teamId).toBe(owner);
    const file = resolveBackupPath(root, archive.filePath), bytes = gzipSync("example archive");
    await mkdir(dirname(file), { recursive: true }); await writeFile(file, bytes);
    await prisma.backupRecord.update({ where: { id: archive.id }, data: { status: "COMPLETED", checksumSha256: createHash("sha256").update(bytes).digest("hex") } });
    const plan = await restore(req("backups/restore", "POST", {}), params(archive.id));
    expect(plan.status).toBe(200); expect((await plan.json()).offlineRestore).not.toHaveProperty("teamId");
    const response = await download(req(`backups?download=${archive.id}`, "GET"));
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect((await drill(req("backups/drill", "POST"), params(archive.id))).status).toBe(202);
    await prisma.job.updateMany({ where: { createdBy: userId }, data: { status: "COMPLETED" } });
    expect((await deleteBackup(req(`backups?id=${archive.id}`, "DELETE"))).status).toBe(200);
    const failed = await prisma.backupRecord.create({ data: { status: "FAILED", type: "FILES", filePath: "f.tar.gz", teamId: owner, createdBy: userId } });
    expect((await retry(req("backups/retry", "POST"), params(failed.id))).status).toBe(202);
    expect((await voidBackup(req("backups/void", "POST", { reason: "superseded" }), params(failed.id))).status).toBe(200);
    expect((await deleteSchedule(req("backup-schedules/id", "DELETE"), params(schedule.id))).status).toBe(200);
    const logs = await prisma.auditLog.findMany({ where: { actorId: userId } });
    for (const action of ["backup-schedule.update", "backup-schedule.delete", "backup.restore_plan", "backup.download", "backup.drill", "backup.delete", "backup.retry", "backup.void"]) {
      expect(logs.filter(row => row.action === action).map(row => row.teamId)).toEqual([owner]);
    }
  });
  it("keeps newly created backups and schedules at platform scope even from a selected customer", async () => {
    session.currentTeamId = owner;
    expect((await createBackup(req("backups", "POST", { type: "FILES" }))).status).toBe(202);
    expect((await createSchedule(req("backup-schedules", "POST", scheduleData))).status).toBe(201);
    const logs = await prisma.auditLog.findMany({ where: { actorId: userId, action: { in: ["backup.create", "backup-schedule.create"] } } });
    expect(logs.map(row => row.teamId)).toEqual([null, null]);
  });
});
