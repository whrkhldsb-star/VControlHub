// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";

const db = vi.hoisted(() => ({
  $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
  fileEntry: { findFirst: vi.fn(), findMany: vi.fn(), aggregate: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
  userStorageAccess: { findMany: vi.fn() }, storageNode: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
  shareLink: { create: vi.fn(), count: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  shareAccessLog: { findMany: vi.fn(), groupBy: vi.fn() }, user: { findUnique: vi.fn() },
  mediaUploadSession: { findFirst: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  mediaItem: { upsert: vi.fn(), createMany: vi.fn(), update: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn() },
  syncJob: { findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() }, syncLog: { create: vi.fn(), update: vi.fn() },
  server: { findMany: vi.fn() }, downloadTask: { updateMany: vi.fn() },
}));
const m = vi.hoisted(() => ({
  actor: null as SessionPayload | null, token: vi.fn(), tokenOwner: vi.fn(), node: vi.fn(), lock: vi.fn(),
  free: vi.fn(), shaRead: vi.fn(), stat: vi.fn(), remoteStat: vi.fn(), rename: vi.fn(), unlink: vi.fn(),
  index: vi.fn(), publication: vi.fn(), remote: vi.fn(), agent: vi.fn(), recycle: vi.fn(), csrf: vi.fn(),
  readable: vi.fn(), after: vi.fn(), release: vi.fn(), legs: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/auth/authorization", async original => ({ ...await original<typeof import("@/lib/auth/authorization")>(), requirePermission: async () => m.actor }));
vi.mock("@/lib/auth/api-guard", () => ({ withApiRoute: async (req: Request, options: { bodySchema?: { parse: (body: unknown) => unknown } }, handle: (ctx: unknown) => Promise<Response>) =>
  handle({ session: m.actor, body: options.bodySchema?.parse(await req.json()) }) }));
vi.mock("@/lib/auth/api-token-verification", () => ({ verifyApiToken: m.token }));
vi.mock("@/lib/auth/owner-session", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/auth/owner-session")>(), loadApiTokenOwnerSession: m.tokenOwner }));
vi.mock("@/lib/storage/mutation-lock", () => ({ lockStorageWrite: m.lock }));
vi.mock("@/lib/storage/fs-backend", async original => ({ ...await original<typeof import("@/lib/storage/fs-backend")>(), readBackingObject: m.shaRead, statBackingObject: m.stat, renameBackingObject: m.rename, deleteBackingObject: m.unlink }));
vi.mock("@/lib/storage/remote-containment", () => ({ resolveStorageRemotePath: async (_node: unknown, path: string) => ({ remotePath: path }) }));
vi.mock("@/lib/storage/archive-access", async original => ({ ...await original<typeof import("@/lib/storage/archive-access")>(), assertNotRecycled: m.recycle }));
vi.mock("@/lib/storage/agent-file-queue", () => ({ getFileChannel: () => ({ id: "share" }), callFileAgent: m.agent }));
vi.mock("@/lib/ssh/client", async original => ({ ...await original<typeof import("@/lib/ssh/client")>(), execRemoteCommand: m.remote, statRemoteEntry: m.remoteStat }));
vi.mock("@/lib/i18n/translations", async original => ({ ...await original<typeof import("@/lib/i18n/translations")>(), getServerLocale: async () => "en" }));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), after: m.after }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/sync/runtime-legs", () => ({ runSyncLegs: m.legs }));
vi.mock("@/lib/crypto/service", async original => ({ ...await original<typeof import("@/lib/crypto/service")>(), encrypt: () => "encrypted-cleanup" }));
import { serializeSyncJob } from "@/lib/sync/serialize-job";
import { listSyncJobs } from "@/lib/sync/service-crud";
import { POST as runSync } from "@/app/api/sync-jobs/[id]/run/route";

const actor: SessionPayload = { userId: "user", username: "owner", roles: ["operator"], mustChangePassword: false,
  currentTeamId: "team", permissions: ["share:create", "share:read", "storage:read", "storage:write", "storage:delete"] };
const node = { id: "drive", driver: "SFTP", basePath: "/root", teamId: "team", host: null, port: null, username: null, hostKeySha256: null, server: null };
const server = { id: "srv", teamId: "team", username: "user", host: "fixture.invalid", port: 22, hostKeySha256: null, storageNode: node };
const job = { id: "job", name: "nightly", sourceServerId: "a", targetServerId: "b", sourcePath: "/root/docs", targetPath: "/root/target",
  sourceServer: { ...server, id: "a", name: "A" }, targetServer: { ...server, id: "b", name: "B" }, compress: false, deleteOrphans: false,
  lastSyncAt: null, lastSyncResult: null, schedule: null, status: "IDLE", syncType: "BACKUP", teamId: "team", createdBy: "user",
  createdAt: new Date(1234), updatedAt: new Date(1234), syncLogs: [] };

beforeEach(() => {
  vi.resetAllMocks();
  m.actor = actor;
  db.$transaction.mockImplementation(async fn => Array.isArray(fn) ? Promise.all(fn) : fn(db));
  db.storageNode.findFirst.mockResolvedValue(node);
  db.userStorageAccess.findMany.mockResolvedValue([]);
  db.fileEntry.findFirst.mockResolvedValue(null);
  db.fileEntry.updateMany.mockResolvedValue({ count: 1 });
  db.shareLink.findMany.mockResolvedValue([]);
  m.node.mockResolvedValue({ node, credentials: {} });
  m.lock.mockResolvedValue({ nodeId: node.id, hasQuotaLock: true, release: m.release });
  m.remoteStat.mockResolvedValue({ type: "file", size: 3 });
  m.publication.mockResolvedValue(Object.assign(m.release, { assertHeld: vi.fn(), signal: new AbortController().signal }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("AW2 · transfers, sharing, media, and sync", () => {
  it("S4B-P2-6: unprivileged sync-job projections never expose either host", () => {
    for (const permission of ["storage:read", "server:read", "storage:manage-node"] as const) {
      const view = serializeSyncJob(job as never, { ...actor, permissions: [permission] });
      for (const endpoint of [view.sourceServer, view.targetServer]) expect(endpoint?.host).toBe(permission === "storage:read" ? null : server.host);
    }
  });

  it("S4B-P2-10: the cursor skips hidden paths and resumes after the last visible job", async () => {
    const rows = Array.from({ length: 204 }, (_, i) => ({ ...job, id: `j${i}`, sourcePath: i === 200 || i === 202 ? "/root/docs" : "/root/hidden" }));
    db.storageNode.findMany.mockResolvedValue(["a", "b"].map(serverId => ({ serverId, basePath: "/root", accessGrants: [{ pathPrefix: serverId === "a" ? "docs" : "target", canRead: true }] })));
    db.syncJob.findMany.mockImplementation(async ({ cursor, take }) => { const start = cursor ? rows.findIndex(row => row.id === cursor.id) + 1 : 0; return rows.slice(start, start + take); });
    const first = await listSyncJobs(actor, { limit: 1 }); expect(first.jobs.map(j => j.id)).toEqual(["j200"]); expect(first.nextCursor).toBe("j200");
    const second = await listSyncJobs(actor, { limit: 1, cursor: first.nextCursor! }); expect(second.jobs.map(j => j.id)).toEqual(["j202"]); expect(second.nextCursor).toBeNull();
  });

  it("S4B-P2-11: the HTTP acknowledgement identifies the SyncLog committed before any remote step of the run", async () => {
    m.actor = { ...actor, permissions: [...actor.permissions!, "server:ssh"] };
    db.syncJob.findFirst.mockResolvedValue(null);
    db.syncJob.findFirst.mockResolvedValueOnce(job).mockResolvedValueOnce(job).mockResolvedValueOnce(null);
    db.syncJob.updateMany.mockResolvedValue({ count: 1 });
    // The run's checks start in the request; one that takes long is answered once the request stops waiting.
    m.legs.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const pending = runSync(new Request("http://local/api/sync-jobs/job/run", { method: "POST" }), { params: Promise.resolve({ id: job.id }) });
      await vi.advanceTimersByTimeAsync(30_000);
      const response = await pending;
      expect(response.status).toBe(202); const body = await response.json();
      expect(body).toMatchObject({ success: true, jobId: job.id, job: { id: job.id, status: "RUNNING" } });
      expect(db.syncLog.create.mock.lastCall![0].data).toMatchObject({ id: body.runId, status: "RUNNING", syncJobId: job.id });
      expect(db.syncLog.create.mock.invocationCallOrder[0]).toBeLessThan(m.after.mock.invocationCallOrder[0]!);
      expect(db.syncLog.create.mock.invocationCallOrder[0]).toBeLessThan(m.remote.mock.invocationCallOrder[0] ?? Infinity);
    } finally { vi.useRealTimers(); }
  });
});
