// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/media/route";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { claimNextJob } from "@/lib/job/service";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { encodeExpectedTeam, EXPECTED_TEAM_HEADER } from "@/lib/http/expected-team";
import { admitLegacyMediaScan, enqueueMediaScan, executeMediaScan, mediaScanStatus, runMediaScanWorkerOnce } from "../scan-job";
import * as media from "../service";

const auth = vi.hoisted(() => ({ session: null as TeamSession | null }));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: async () => ({ session: auth.session }) }));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("durable media scan (PostgreSQL)", () => {
  const a = randomUUID(), b = randomUUID(), userId = randomUUID(), member = randomUUID(), template = randomUUID();
  const n1 = randomUUID(), n2 = randomUUID(), other = randomUUID();
  const all: TeamSession = { userId, roles: ["admin"], currentTeamId: null };
  const inA = { ...all, currentTeamId: a }, inB = { ...all, currentTeamId: b };
  const customer: TeamSession = { userId: member, roles: [], currentTeamId: a, permissions: ["media:manage", "storage:read"] };
  const mine = { type: "media.scan", createdBy: { in: [userId, member] } };
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "media-scan-"));
    await Promise.all([n1, n2, other].map(id => mkdir(join(root, id))));
    await prisma.team.createMany({ data: [a, b].map(id => ({ id, name: id, slug: id })) });
    await prisma.user.createMany({ data: [userId, member].map(id => ({ id, username: id, status: "ACTIVE", passwordHash: "fixture", mustChangePassword: false, currentTeamId: a })) });
    const role = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "Administrator" }, update: {} });
    await prisma.userRole.create({ data: { userId, roleId: role.id } });
    await prisma.identityTemplate.create({ data: { id: template, name: "Scan manager", permissions: ["storage:read", "media:manage"] } });
    await prisma.teamMember.create({ data: { teamId: a, userId: member, identityTemplateId: template } });
    await prisma.storageNode.createMany({ data: [n1, n2, other].map(id => ({ id, name: id, teamId: id === other ? b : a, driver: "LOCAL", basePath: join(root, id) })) });
  });
  afterEach(async () => { vi.restoreAllMocks(); await prisma.job.deleteMany({ where: mine }); });
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { actorId: { in: [userId, member] } } });
    await prisma.mediaItem.deleteMany({ where: { storageNodeId: { in: [n1, n2, other] } } });
    await prisma.storageNode.deleteMany({ where: { id: { in: [n1, n2, other] } } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, member] } } });
    await prisma.identityTemplate.deleteMany({ where: { id: template } });
    await prisma.team.deleteMany({ where: { id: { in: [a, b] } } });
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("admits without a folder scan, coalesces concurrent clicks, and arbitrates overlapping scopes in both directions", async () => {
    const requests = await Promise.all(Array.from({ length: 6 }, () => enqueueMediaScan(inA, n1, randomUUID())));
    expect(new Set(requests.map(j => j.id)).size).toBe(1);
    expect(requests[0]).toMatchObject({ status: "PENDING", stage: "queued", result: null });
    expect(await prisma.fileEntry.count({ where: { storageNodeId: n1 } })).toBe(0);
    expect((await enqueueMediaScan(inA, n2, null)).id).not.toBe(requests[0]!.id);
    expect((await enqueueMediaScan(inB, null, null)).status).toBe("PENDING");
    for (const scope of [inA, all]) await expect(enqueueMediaScan(scope, null, null)).rejects.toMatchObject({ status: 409 });
    await expect(enqueueMediaScan(customer, n1, null)).rejects.toMatchObject({ status: 409 });
    await expect(mediaScanStatus(inB, requests[0]!.id)).rejects.toMatchObject({ status: 404 });
    await expect(mediaScanStatus(customer, requests[0]!.id)).rejects.toMatchObject({ status: 404 });
    await expect(enqueueMediaScan(customer, other, null)).rejects.toMatchObject({ status: 404 });
    await expect(admitLegacyMediaScan()).rejects.toMatchObject({ status: 409 });
    await prisma.job.deleteMany({ where: mine });
    const release = await admitLegacyMediaScan();
    try { await expect(enqueueMediaScan(all, null, null)).rejects.toMatchObject({ status: 409 }); }
    finally { await release(); }
    const global = await enqueueMediaScan(all, null, null);
    expect((await mediaScanStatus(all))?.id).toBe(global.id);
    expect(await mediaScanStatus(inA)).toBeNull();
    await expect(enqueueMediaScan(inA, n2, null)).rejects.toMatchObject({ status: 409 });
    await expect(enqueueMediaScan(inB, null, null)).rejects.toMatchObject({ status: 409 });
  });

  it.each([true, false])("compares the bound node customer to a full scan in either admission order (node first: %s)", async nodeFirst => {
    if (nodeFirst) await enqueueMediaScan(all, n1, null);
    const full = await enqueueMediaScan(inB, null, null);
    const node = await enqueueMediaScan(all, n1, null);
    expect(full.id).not.toBe(node.id);
    await expect(enqueueMediaScan(inA, null, null)).rejects.toMatchObject({ status: 409 });
    await expect(enqueueMediaScan(all, other, null)).rejects.toMatchObject({ status: 409 });
    await expect(enqueueMediaScan(customer, n1, null)).rejects.toMatchObject({ status: 409 });
    await expect(enqueueMediaScan(all, null, null)).rejects.toMatchObject({ status: 409 });
  });

  it("admits ten warmed full-scan requests in under two seconds at p95 with a 50,000-file inventory", async () => {
    const node = await prisma.storageNode.create({ data: { teamId: a, driver: "LOCAL", name: "50k fixture", basePath: process.env.MEDIA_SCAN_BENCHMARK_ROOT ?? join(root, n1) } });
    try {
      await prisma.$executeRaw`INSERT INTO file_entries (id, name, "entryType", "relativePath", "storageNodeId", "updatedAt")
        SELECT ${node.id} || i, p, 'FILE', p, ${node.id}, CURRENT_TIMESTAMP FROM generate_series(0,49999) i,
        LATERAL (SELECT 'img-' || lpad(i::text,5,'0') || '.png' AS p) f`;
      auth.session = inA;
      const admit = async () => {
        const response = await POST(new Request(`http://local/api/media?job=1&requestKey=${randomUUID()}`, { method: "POST", headers: { [EXPECTED_TEAM_HEADER]: encodeExpectedTeam(a) } }));
        expect(response.status).toBe(202);
        const { job } = await response.json();
        expect(job).toMatchObject({ status: "PENDING", result: null });
        return job.id as string;
      };
      const samples: number[] = [];
      for (let i = 0; i <= 10; i++) {
        const start = performance.now();
        const id = await admit();
        if (i) samples.push(performance.now() - start);
        // Measure new admissions rather than replay latency; no worker traverses the fixture.
        await prisma.job.delete({ where: { id } });
      }
      const p95 = [...samples].sort((x, y) => x - y)[Math.ceil(samples.length * 0.95) - 1]!;
      console.info("media.scan admission (ms)", { samples: samples.map(n => Number(n.toFixed(1))), p95: Number(p95.toFixed(1)) });
      expect(p95).toBeLessThan(2_000);
      expect(await prisma.fileEntry.count({ where: { storageNodeId: node.id } })).toBe(50_000);
      expect(await prisma.mediaItem.count({ where: { storageNodeId: node.id } })).toBe(0);
      if (process.env.MEDIA_SCAN_BENCHMARK_ROOT) expect((await readdir(node.basePath)).length).toBe(50_000);
    } finally { auth.session = null; await prisma.storageNode.delete({ where: { id: node.id } }); }
  }, 30_000);

  it("resumes the committed media page after a worker interruption; scopes inventory, file writes and orphan removal to the target", async () => {
    const paths = Array.from({ length: 205 }, (_, i) => `${i}.png`);
    await Promise.all(paths.map(path => writeFile(join(root, n1, path), "x")));
    await writeFile(join(root, n2, "not-scanned.png"), "y");
    for (const id of [n1, n2, other]) await prisma.mediaItem.create({ data: { storageNodeId: id, fileEntryId: id + "-missing", name: "gone.png", relativePath: "gone.png", mediaType: "image", mimeType: "image/png", tags: [] } });
    const key = randomUUID(), duplicateKey = randomUUID();
    const queued = await enqueueMediaScan(inA, n1, key);
    expect((await enqueueMediaScan(inA, n1, duplicateKey)).id).toBe(queued.id);
    const old = (await claimNextJob({ types: ["media.scan"], workerId: "old", leaseMs: 60_000 }))!;
    const page = media.scanMediaPage;
    const seam = vi.spyOn(media, "scanMediaPage").mockImplementationOnce(page).mockImplementationOnce(async input => {
      // Lose the process after writing page two, before its transaction can checkpoint.
      await page(input); throw new Error("worker interrupted");
    });
    try { await expect(executeMediaScan(old, "old")).rejects.toThrow("worker interrupted"); }
    finally { seam.mockRestore(); }
    expect(await mediaScanStatus(inA, queued.id)).toMatchObject({ status: "RUNNING", stage: "scanning", result: { scanned: 100, created: 100, indexing: { directories: 1 } } });
    expect(await prisma.mediaItem.count({ where: { storageNodeId: n1, createdBy: userId } })).toBe(100);
    await prisma.job.update({ where: { id: old.id }, data: { leaseExpiresAt: new Date(0) } });
    const next = (await claimNextJob({ types: ["media.scan"], workerId: "new", leaseMs: 60_000 }))!;
    expect(next.attempts).toBe(old.attempts + 1);
    await expect(executeMediaScan(old, "old")).rejects.toBeInstanceOf(LeaseLostError);
    await executeMediaScan(next, "new");
    const done = await mediaScanStatus(inA, queued.id);
    expect(done).toMatchObject({ status: "COMPLETED", result: { scanned: 205, upserted: 205, created: 205, updated: 0, unchanged: 0, removed: 1,
      byType: { image: 205, video: 0, audio: 0 }, indexing: { nodes: 1, directories: 1, partial: false, reasons: [] } } });
    expect(await prisma.fileEntry.count({ where: { storageNodeId: n2 } })).toBe(0);
    expect(await prisma.mediaItem.count({ where: { fileEntryId: { in: [n2 + "-missing", other + "-missing"] } } })).toBe(2);
    for (const retryKey of [key, duplicateKey]) expect(await enqueueMediaScan(inA, n1, retryKey)).toEqual(done);
    expect(await prisma.job.count({ where: mine })).toBe(1);
    expect(await prisma.auditLog.count({ where: { actorId: userId, action: "media.scan", detail: { path: ["jobId"], equals: queued.id } } })).toBe(1);
  }, 30_000);

  it("rechecks the creator's current permissions and the target's bound customer", async () => {
    const queued = await enqueueMediaScan(customer, n2, null);
    await prisma.identityTemplate.update({ where: { id: template }, data: { permissions: ["storage:read"] } });
    try { await runMediaScanWorkerOnce(); }
    finally { await prisma.identityTemplate.update({ where: { id: template }, data: { permissions: ["storage:read", "media:manage"] } }); }
    expect(await mediaScanStatus(customer, queued.id)).toMatchObject({ status: "FAILED", result: null });
    const target = await enqueueMediaScan(all, n2, null);
    await prisma.storageNode.update({ where: { id: n2 }, data: { teamId: b } });
    try { await runMediaScanWorkerOnce(); }
    finally { await prisma.storageNode.update({ where: { id: n2 }, data: { teamId: a } }); }
    expect(await mediaScanStatus(all, target.id)).toMatchObject({ status: "FAILED", result: null });
    expect(await prisma.fileEntry.count({ where: { storageNodeId: n2 } })).toBe(0);
  });

  it("executes under live path grants and reports incomplete inventory without returning folder names", async () => {
    await mkdir(join(root, n2, "allowed")); await writeFile(join(root, n2, "allowed", "found.png"), "z");
    await prisma.userStorageAccess.create({ data: { storageNodeId: n2, userId: member, pathPrefix: "allowed", canRead: true } });
    await prisma.userStorageAccess.create({ data: { storageNodeId: n2, userId: member, pathPrefix: "missing-folder", canRead: true } });
    const queued = await enqueueMediaScan(customer, n2, null);
    await runMediaScanWorkerOnce();
    const done = await mediaScanStatus(customer, queued.id);
    expect(done).toMatchObject({ status: "COMPLETED", result: { created: 1, scanned: 1, indexing: { errorCount: 1, partial: true, reasons: ["errors"] } } });
    expect(JSON.stringify(done)).not.toContain("missing-folder");
    expect(await prisma.fileEntry.findMany({ where: { storageNodeId: n2 }, select: { relativePath: true } })).toEqual([{ relativePath: "allowed/found.png" }]);
  });
});
