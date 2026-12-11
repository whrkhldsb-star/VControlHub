import { spawnSync } from "node:child_process";
import { File as NodeFile } from "node:buffer";
import { randomUUID, webcrypto } from "node:crypto";
import { createElement, type ReactElement } from "react";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHookWithI18n, renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import type { SessionPayload } from "@/lib/auth/session";

const db = vi.hoisted(() => ({
  $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
  fileEntry: { findFirst: vi.fn(), findMany: vi.fn(), aggregate: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
  userStorageAccess: { findMany: vi.fn() }, storageNode: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
  shareLink: { create: vi.fn(), count: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  shareAccessLog: { findMany: vi.fn(), groupBy: vi.fn() }, user: { findUnique: vi.fn() },
  mediaUploadSession: { findFirst: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  mediaItem: { upsert: vi.fn(), createMany: vi.fn(), update: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn() },
  syncJob: { findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() }, syncLog: { create: vi.fn() },
  server: { findMany: vi.fn() }, downloadTask: { updateMany: vi.fn() },
}));
const m = vi.hoisted(() => ({
  actor: null as SessionPayload | null, token: vi.fn(), tokenOwner: vi.fn(), node: vi.fn(), lock: vi.fn(),
  free: vi.fn(), shaRead: vi.fn(), stat: vi.fn(), remoteStat: vi.fn(), rename: vi.fn(), unlink: vi.fn(),
  index: vi.fn(), publication: vi.fn(), remote: vi.fn(), agent: vi.fn(), recycle: vi.fn(), csrf: vi.fn(),
  readable: vi.fn(), after: vi.fn(), release: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/auth/authorization", async original => ({ ...await original<typeof import("@/lib/auth/authorization")>(), requirePermission: async () => m.actor }));
vi.mock("@/lib/auth/page-guard", () => ({ requirePagePermission: () => m.actor }));
vi.mock("@/lib/http/api-guard", () => ({ withApiRoute: async (req: Request, options: { bodySchema?: { parse: (body: unknown) => unknown } }, handle: (ctx: unknown) => Promise<Response>) =>
  handle({ session: m.actor, body: options.bodySchema?.parse(await req.json()) }) }));
vi.mock("@/lib/api-token/service", () => ({ verifyApiToken: m.token }));
vi.mock("@/lib/api-token/authorization", async original => ({ ...await original<typeof import("@/lib/api-token/authorization")>(), loadApiTokenOwnerSession: m.tokenOwner }));
vi.mock("@/lib/storage/mutation-lock", () => ({ lockStorageWrite: m.lock }));
vi.mock("@/lib/storage/fs-backend", async original => ({ ...await original<typeof import("@/lib/storage/fs-backend")>(), readBackingObject: m.shaRead, statBackingObject: m.stat, renameBackingObject: m.rename, deleteBackingObject: m.unlink }));
vi.mock("@/lib/storage/remote-containment", () => ({ resolveStorageRemotePath: async (_node: unknown, path: string) => ({ remotePath: path }) }));
vi.mock("@/lib/storage/sftp-node", () => ({ getSftpNodeConnection: m.node }));
vi.mock("@/lib/storage/archive-access", async original => ({ ...await original<typeof import("@/lib/storage/archive-access")>(), assertNotRecycled: m.recycle }));
vi.mock("@/lib/storage/agent-file-queue", () => ({ getFileChannel: () => ({ id: "share" }), callFileAgent: m.agent }));
vi.mock("@/lib/ssh/client", async original => ({ ...await original<typeof import("@/lib/ssh/client")>(), execRemoteCommand: m.remote, statRemoteEntry: m.remoteStat }));
vi.mock("@/lib/downloads/helpers", async original => ({ ...await original<typeof import("@/lib/downloads/helpers")>(), indexDownloadedFileEntry: m.index }));
vi.mock("@/lib/downloads/publication-lock", () => ({ lockDownloadPublication: m.publication }));
vi.mock("@/lib/upload/limits", async original => ({ ...await original<typeof import("@/lib/upload/limits")>(), freeBytesOn: m.free }));
vi.mock("@/lib/server/inventory", () => ({ readableBoundDriveIds: m.readable }));
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: m.csrf }));
vi.mock("@/lib/i18n/server-locale", async original => ({ ...await original<typeof import("@/lib/i18n/server-locale")>(), withServerActionLocale: (fn: () => unknown) => fn(), serverT: async () => (k: string) => k }));
vi.mock("@/lib/i18n/translations", async original => ({ ...await original<typeof import("@/lib/i18n/translations")>(), getServerLocale: async () => "en" }));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), after: m.after }));
vi.mock("@/lib/ws/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));
vi.mock("@/lib/crypto/service", async original => ({ ...await original<typeof import("@/lib/crypto/service")>(), encrypt: () => "encrypted-cleanup" }));

import { POST as sftp } from "@/app/api/storage/sftp-ops/route";
import { renameFileEntryAction } from "@/app/storage/actions-directories";
import DownloadsPage from "@/app/downloads/page";
import { DownloadsClient } from "@/app/downloads/downloads-client";
import { SharePasswordGate } from "@/app/share/[token]/share-password-gate";
import { useImageBedActions } from "@/app/image-bed/use-image-bed-actions";
import { assertStorageAccess, lockStorageWriteAccess } from "@/lib/storage/access-control";
import { reconcileBufferWrite } from "@/lib/storage/reconcile-buffer-write";
import { createAgentFileClient } from "@/lib/storage/agent-file-client";
import { authenticateWebDavRequest } from "@/lib/webdav/auth";
import { openRepresentation, putConditionsPass } from "@/lib/webdav/representation";
import { supportsWebDavDriver } from "@/lib/webdav/handler-internals";
import { deletionGeneration } from "@/lib/files/deletion-generation";
import { completeDirectDownload } from "@/lib/downloads/direct-publication";
import { probeDirectDownloadRemote } from "@/lib/downloads/reconcile";
import { buildDirectDownloadCommand, buildDirectDownloadStopCommand, directLaunchProbeCommand, getDirectDownloadLogCommand, publishDirectDownloadCommand } from "@/lib/downloads/remote-command";
import { ConflictError } from "@/lib/errors";
import { appendMediaUploadChunk, cleanupMediaUploadTempDir, reserveUploadAssembly } from "@/lib/upload/service";
import { UPLOAD_DISK_RESERVE_BYTES } from "@/lib/upload/limits";
import { uploadContentFingerprint } from "@/lib/upload/content-fingerprint";
import { createShareLink, getShareAccessReport, listShareAccessLogs, listShareLinkPage } from "@/lib/share-link/service";
import { scanMediaFromFileEntries } from "@/lib/media/service";
import { serializeSyncJob } from "@/lib/sync/serialize-job";
import { listSyncJobs } from "@/lib/sync/service-crud";
import { POST as runSync } from "@/app/api/sync-jobs/[id]/run/route";

const actor: SessionPayload = { userId: "user", username: "owner", roles: ["operator"], mustChangePassword: false,
  currentTeamId: "team", permissions: ["share:create", "share:read", "storage:read", "storage:write", "storage:delete"] };
const node = { id: "drive", driver: "SFTP", basePath: "/root", teamId: "team", host: null, port: null, username: null, hostKeySha256: null, server: null };
const server = { id: "srv", teamId: "team", username: "user", host: "fixture.invalid", port: 22, hostKeySha256: null, storageNode: node };
const src = "docs/Old.txt", dest = "docs/New.txt";
const grant = { id: "grant", pathPrefix: "docs", canRead: true, canWrite: true, canDelete: true, quotaBytes: null, maxFileBytes: null };
const postSftp = (body: Record<string, unknown>) => sftp(new Request("http://local/api/storage/sftp-ops", { method: "POST", body: JSON.stringify({ nodeId: node.id, path: src, ...body }) }));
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

describe("AW2 · agent, storage, and WebDAV", () => {
  const linuxGo = process.platform === "linux" && spawnSync("go", ["version"]).status === 0;
  it.skipIf(!linuxGo)("S4A-P1-1: pinned traversal rejects cross-mount descents, including same-device binds", () => {
    const result = spawnSync("go", ["test", "-v", "-run", "^Test(DeletionMountBoundary|RecursiveDeleteRefusesNestedMounts)$"], { cwd: "agent-files", encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("--- PASS: TestDeletionMountBoundary");
  }, 120000);

  it("S4A-P1-2: only an unindexed remote target is physically deleted", async () => {
    db.fileEntry.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await (await postSftp({ action: "delete" })).json()).toMatchObject({ physicalDeleted: false, indexDeleted: true });
    expect(m.unlink).not.toHaveBeenCalled();
    expect(await (await postSftp({ action: "delete" })).json()).toMatchObject({ physicalDeleted: true, indexDeleted: false });
    expect(m.unlink).toHaveBeenCalledOnce();
  });

  it("S4A-P1-3: compound reads need both the owner's permission and the token's scope", async () => {
    const writer = { ...actor, permissions: ["storage:write" as const] };
    expect(await assertStorageAccess({ session: writer, storageNodeId: node.id, relativePath: src, operation: "read" })).toMatchObject({ allowed: false });
    const request = new Request("http://local/dav", { headers: { authorization: "Bearer fixture" } });
    for (const method of ["COPY", "MOVE"]) {
      m.token.mockResolvedValue({ userId: actor.userId, scopes: ["storage:write"] }); m.tokenOwner.mockResolvedValue(actor);
      await expect(authenticateWebDavRequest(request, method)).rejects.toThrow();
      m.token.mockResolvedValue({ userId: actor.userId, scopes: ["storage:write", "read"] }); m.tokenOwner.mockResolvedValue(writer);
      await expect(authenticateWebDavRequest(request, method)).rejects.toThrow();
      m.tokenOwner.mockResolvedValue(actor);
      expect((await authenticateWebDavRequest(request, method)).session.permissions).toEqual(["storage:read", "storage:write"]);
    }
  });

  it("S4A-P1-4: a file-manager rename cannot move a write-only source", async () => {
    db.fileEntry.findFirst.mockResolvedValue({ id: "f", storageNodeId: node.id, storageNode: node, entryType: "FILE", relativePath: src });
    db.userStorageAccess.findMany.mockResolvedValue([{ ...grant, canRead: false }]);
    const form = new FormData(); form.set("fileEntryId", "f"); form.set("newName", "New.txt");
    expect(await renameFileEntryAction(null, form)).toHaveProperty("error");
    expect(db.userStorageAccess.findMany).toHaveBeenCalledOnce();
    expect(m.lock).not.toHaveBeenCalled(); expect(m.rename).not.toHaveBeenCalled();
  });

  it("S4A-P2-1: distinguishes confirmed bytes, missing new files, and uncertain writes", async () => {
    const error = new Error("ack lost"), rollback = vi.fn(async () => ({ count: 1 }));
    const input = { storageNode: node, relativePath: src, content: Buffer.from("new"), wasAbsent: true, error, rollback };
    m.stat.mockResolvedValue({ size: 3 }); m.shaRead.mockResolvedValueOnce(Buffer.from("new")).mockResolvedValueOnce(Buffer.from("old"));
    await expect(reconcileBufferWrite(input)).resolves.toBeUndefined();
    await expect(reconcileBufferWrite(input)).rejects.toMatchObject({ cause: error });
    expect(rollback).not.toHaveBeenCalled();
    m.stat.mockResolvedValue(null);
    await expect(reconcileBufferWrite(input)).rejects.toBe(error); expect(rollback).toHaveBeenCalledOnce();
  });

  it("S4A-P2-2: an unsuccessful reverse rename reports both paths and both failures", async () => {
    m.stat.mockResolvedValueOnce(null).mockResolvedValueOnce({ size: 3, isDirectory: false }).mockResolvedValueOnce(null);
    m.rename.mockRejectedValue(new Error("remote refusal"));
    db.fileEntry.updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error("reverse refusal"));
    const res = await postSftp({ action: "rename", newPath: dest });
    expect(res.status).toBe(500);
    const body = await res.json(); expect(body.code).toBe("FILE_OPERATION_UNCERTAIN");
    for (const detail of [src, dest, "remote refusal", "reverse refusal"]) expect(body.error).toContain(detail);
  });

  it("S4A-P2-3: the locked Windows lookup binds the original row and accepts its case alias", async () => {
    const alias = "docs/Old_%25.txt", literal = "docs/Old\\_\\%25.txt";
    m.node.mockResolvedValue({ node, credentials: { windowsOpenSsh: true } });
    db.userStorageAccess.findMany.mockResolvedValue([grant]);
    db.fileEntry.findFirst.mockImplementation(async ({ where, select }) => select.entryType ? { id: "original", entryType: "FILE", size: BigInt(3) }
      : where.id === "original" && where.relativePath.equals === literal && where.relativePath.mode === "insensitive" ? { id: "original" } : null);
    m.stat.mockResolvedValue(null);
    expect((await postSftp({ action: "rename", path: alias, newPath: dest })).status).toBe(200);
    expect(db.fileEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "original", relativePath: { equals: literal, mode: "insensitive" } }) }));
    expect(m.rename).toHaveBeenCalledOnce();
  });

  it("S4A-P2-4: restore measures under lock and charges growth only to the grants covering each file", async () => {
    db.userStorageAccess.findMany.mockResolvedValue([{ ...grant, quotaBytes: BigInt(100) }, { ...grant, id: "inner", pathPrefix: "docs/a", quotaBytes: BigInt(20) }]);
    db.fileEntry.aggregate.mockImplementation(async ({ where }) => ({ _sum: { size: BigInt(where.OR[0].relativePath === "docs/a" ? 18 : 80) } }));
    const measureRestore = vi.fn(async () => [{ relativePath: "docs/a", size: 19, indexedSize: 17 }, { relativePath: "docs/b", size: 8, indexedSize: 2 }]);
    const input = { session: actor, storageNodeId: node.id, relativePath: "docs", operation: "delete" as const, measureRestore };
    const admitted = await lockStorageWriteAccess(input); expect(admitted.allowed).toBe(true); await admitted.releaseQuotaGuard?.();
    expect(m.lock.mock.invocationCallOrder[0]).toBeLessThan(measureRestore.mock.invocationCallOrder[0]!);
    measureRestore.mockResolvedValueOnce([{ relativePath: "docs/a", size: 20, indexedSize: 17 }]);
    expect(await lockStorageWriteAccess(input)).toMatchObject({ allowed: false, matchedGrantId: "inner" });
  });

  it("S4A-P2-5: weak stat validators cannot authorize a same-size conditional overwrite", async () => {
    m.stat.mockResolvedValue({ size: 3, lastModifiedMs: 1000, isDirectory: false });
    const { etag } = await openRepresentation(node as never, src, { metadataOnly: true });
    expect(etag).toMatch(/^W\//);
    for (const candidate of [etag, etag.slice(2)]) {
      expect(putConditionsPass(new Headers({ "If-Match": candidate }), true, etag)).toBe(false);
      expect(putConditionsPass(new Headers({ "If-None-Match": candidate }), true, etag)).toBe(false);
    }
    expect(putConditionsPass(new Headers({ "If-Match": "*" }), true, etag)).toBe(true);
  });

  it("S4A-P2-6: the AGENT checks the initial version and compares the staged rename identity", async () => {
    const client = createAgentFileClient(node.id);
    m.agent.mockResolvedValue({ digest: "b".repeat(64) });
    const original = await client.renameIdentity(src, "before-rename");
    expect(await client.renameIdentity("docs/.vcontrolhub-webdav-delete-a.staged")).toBe(original);
    expect(m.agent.mock.calls.map(args => args[2])).toEqual([{ op: "stat", path: src, step: "rename-identity", version: "before-rename" },
      { op: "stat", path: "docs/.vcontrolhub-webdav-delete-a.staged", step: "rename-identity" }]);
    m.agent.mockResolvedValue({ entry: { etag: "legacy-agent" } });
    await expect(client.renameIdentity(src, "before-rename")).rejects.toThrow();
  });

  it("S4A-P2-7: every served driver is offered for WebDAV setup", () => {
    expect(["LOCAL", "SFTP", "WEBDAV", "AGENT", "unknown"].filter(supportsWebDavDriver)).toEqual(["LOCAL", "SFTP", "WEBDAV", "AGENT"]);
  });

  it("S4A-P2-8: a dismissal survives rerender but not a second deletion of the same row", () => {
    const row = { id: "same", deleteBatchId: "first", deletedAt: new Date(0) };
    const dismissed = new Set([deletionGeneration(row)]);
    expect(dismissed.has(deletionGeneration({ ...row }))).toBe(true);
    expect(dismissed.has(deletionGeneration({ ...row, deleteBatchId: "second" }))).toBe(false);
    expect(deletionGeneration({ id: row.id, deletedAt: row.deletedAt })).toBe(deletionGeneration({ id: row.id, deletedAt: row.deletedAt.toISOString() }));
  });
});

describe("AW2 · transfers, sharing, media, and sync", () => {
  it("S4B-P1-1: a deletion between transfer and publish wins; recovery rechecks before indexing", async () => {
    const task = { id: "download", targetPath: "/root/docs", server }, ready = { state: "READY" as const, size: "3", resolvedFileName: "out" };
    m.recycle.mockRejectedValueOnce(new ConflictError("recycled")); db.downloadTask.updateMany.mockResolvedValue({ count: 1 });
    m.remote.mockResolvedValueOnce({ stdout: "NOT_RUNNING", exitCode: 0 });
    expect(await completeDirectDownload(task, ready, server)).toBe("failed");
    expect(m.publication).toHaveBeenCalledWith(node.id, "docs/out");
    expect(m.publication.mock.invocationCallOrder[0]).toBeLessThan(m.recycle.mock.invocationCallOrder[0]!);
    expect(m.remote.mock.calls[0]![0].command).not.toContain("mv -fT -- /proc/self/fd/8/body");
    expect(m.index).not.toHaveBeenCalled(); expect(m.release).toHaveBeenCalledOnce();
    m.remote.mockResolvedValue({ stdout: "PUBLISHED", exitCode: 0 });
    db.$queryRaw.mockResolvedValue([{ ...server, nodeId: node.id, basePath: node.basePath }]);
    expect(await completeDirectDownload({ ...task, id: "already-published" }, { ...ready, state: "COMPLETED" }, server)).toBe("completed");
    expect(m.index).toHaveBeenCalledWith(expect.objectContaining({ size: BigInt(3), preserveRecycled: true }), db);
  });

  it("S4B-P1-2: two concurrent assemblers cannot both spend the last free bytes", async () => {
    m.free.mockResolvedValue(UPLOAD_DISK_RESERVE_BYTES + 10);
    const results = await Promise.allSettled([reserveUploadAssembly(8), reserveUploadAssembly(8)]);
    try { expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected"]); }
    finally { for (const r of results) if (r.status === "fulfilled") r.value(); }
    const release = await reserveUploadAssembly(10); release(); release();
    m.free.mockResolvedValue(null); await expect(reserveUploadAssembly(1)).rejects.toHaveProperty("code", "insufficient_storage");
  });

  it("S4B-P2-1: a global administrator appends within the upload row's customer", async () => {
    const id = randomUUID(), now = new Date();
    const row = { id, userId: actor.userId, teamId: "customer", teamBound: true, filename: "f", totalChunks: 1, totalSize: BigInt(1), chunkSize: 1,
      receivedChunks: [], status: "PENDING", expiresAt: new Date(+now + 60000), createdAt: now, updatedAt: now };
    const owner = { id, userId: actor.userId, teamBound: true, teamId: "customer" };
    db.mediaUploadSession.findFirst.mockResolvedValue(row); db.mediaUploadSession.updateMany.mockResolvedValue({ count: 1 });
    db.mediaUploadSession.findUniqueOrThrow.mockResolvedValue({ ...row, receivedChunks: [0] }); m.free.mockResolvedValue(Number.MAX_SAFE_INTEGER);
    try {
      expect((await appendMediaUploadChunk({ sessionId: id, userId: actor.userId, teamId: null, allowAllCustomers: true, index: 0, size: 1, buffer: Buffer.from("1") })).receivedChunks).toEqual([0]);
      expect(db.$queryRaw.mock.lastCall!.slice(1)).toEqual([id, actor.userId, "customer"]);
      expect(db.mediaUploadSession.findFirst).toHaveBeenLastCalledWith({ where: owner });
      expect(db.mediaUploadSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining(owner) }));
    } finally { await cleanupMediaUploadTempDir(id); }
  });

  it("S4B-P2-2: a membership exit after preflight prevents insertion under the creator lock", async () => {
    db.storageNode.findUnique.mockResolvedValue(node); db.user.findUnique.mockResolvedValue({ ...actor, id: actor.userId, roles: [{ role: { key: "operator" } }], teamMembership: null });
    db.$queryRaw.mockResolvedValue([{ id: actor.currentTeamId }]);
    await expect(createShareLink({ session: actor, storageNodeId: node.id, path: src })).rejects.toMatchObject({ status: 403 });
    const queries = db.$queryRaw.mock.calls.map(([sql]) => Array.from(sql as string[]).join("?").replace(/\s+/g, " "));
    expect(queries[0]).toMatch(/FROM teams.*deletedAt.*IS NULL FOR SHARE/);
    expect(queries[1]).toMatch(/FROM "User".*FOR SHARE/);
    expect(db.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(db.user.findUnique.mock.invocationCallOrder[0]!);
    expect(db.shareLink.create).not.toHaveBeenCalled();
  });

  it("S4B-P2-3: launch, cancellation, progress, and recovery address only owner-checked control files", async () => {
    const targetPath = "/root/docs", taskId = "control";
    const commands = [buildDirectDownloadCommand({ taskId, targetPath, basePath: "/root", physicalTargetDir: targetPath,
      url: "https://fixture.invalid/f", sourceResolution: { hostname: "fixture.invalid", address: "192.0.2.1", port: 443 } }),
      buildDirectDownloadStopCommand(taskId, targetPath, { cancel: true, fileName: "f" }), directLaunchProbeCommand(taskId), getDirectDownloadLogCommand(taskId), publishDirectDownloadCommand(taskId, targetPath, "f")];
    m.remote.mockResolvedValue({ stdout: "COMPLETED\n3", exitCode: 65 });
    expect(await probeDirectDownloadRemote({ taskId, targetPath, fileName: "f", url: "https://fixture.invalid/f", pid: 4, sshParams: server })).toEqual({ state: "UNVERIFIED" });
    for (const cmd of [...commands, m.remote.mock.lastCall![0].command as string]) {
      expect(cmd).toContain("/proc/self/fd/9"); expect(cmd).toContain("$(id -u):700");
      expect(new Set(cmd.match(/\/tmp\/app-dl-[\w.-]+/g))).toEqual(new Set(["/tmp/app-dl-control.start"]));
    }
  });

  it("S4B-P2-4: counts, catalogue, individual access logs and reports exclude archived owners", async () => {
    const admin = { ...actor, currentTeamId: null, roles: ["admin" as const], permissions: undefined };
    const active = { team: { isNot: { deletedAt: { not: null } } } };
    db.shareLink.count.mockResolvedValue(0); db.shareLink.findFirst.mockResolvedValue({ id: "s", createdBy: actor.userId });
    db.shareAccessLog.findMany.mockResolvedValue([]); db.shareAccessLog.groupBy.mockResolvedValue([]);
    await listShareLinkPage(admin); await listShareAccessLogs("s", admin); await getShareAccessReport({ session: admin });
    for (const fn of [db.shareLink.count, db.shareLink.findMany]) expect(fn.mock.calls[0]![0].where.AND).toContainEqual(active);
    expect(db.shareLink.findFirst.mock.lastCall![0].where).toMatchObject(active);
    for (const [query] of [...db.shareAccessLog.groupBy.mock.calls, ...db.shareAccessLog.findMany.mock.calls]) expect(query.where.shareLink).toEqual(active);
  });

  it("S4B-P2-5: password submission preserves both ends; whitespace-only creation is refused", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ error: "denied" }, { status: 403 })); vi.stubGlobal("fetch", fetch);
    renderWithI18n(createElement(SharePasswordGate, { token: "t", label: "Password", placeholder: "", failedLabel: "Error", submitLabel: "Send", failedStatusTemplate: "{status}" }));
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: " padded " } }); fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("alert"); expect(JSON.parse(fetch.mock.lastCall![1].body)).toEqual({ password: " padded " });
    await expect(createShareLink({ session: actor, storageNodeId: node.id, path: src, password: " \t " })).rejects.toMatchObject({ status: 400 });
    expect(db.shareLink.create).not.toHaveBeenCalled();
  });

  it("S4B-P2-6: unprivileged sync-job projections never expose either host", () => {
    for (const permission of ["storage:read", "server:read", "storage:manage-node"] as const) {
      const view = serializeSyncJob(job as never, { ...actor, permissions: [permission] });
      for (const endpoint of [view.sourceServer, view.targetServer]) expect(endpoint?.host).toBe(permission === "storage:read" ? null : server.host);
    }
  });

  it("S4B-P2-7: publishing and uploading keep independent node lists and selections", async () => {
    m.csrf.mockImplementation(async url => ({ nodes: [{ id: url.endsWith("read") ? "read-only" : "writable", driver: "SFTP" }] }));
    const { result } = renderHookWithI18n(() => useImageBedActions({ t: key => key, search: "", page: 1, showAll: false, images: [], fetchImages: vi.fn() }));
    await act(async () => { await Promise.all([result.current.openPublishModal(), result.current.fetchStorageNodes(false)]); });
    expect(result.current.publishNodes.map(n => n.id)).toEqual(["read-only"]); expect(result.current.storageNodes.map(n => n.id)).toEqual(["writable"]);
    act(() => {
      result.current.setPublishForm({ storageNodeId: "read-only", relativePath: "existing/image.png", album: "public", filename: "image.png" });
      result.current.setUploadForm({ storageNodeId: "writable", relativePath: "incoming", album: "new" });
    });
    await act(async () => { await result.current.handlePublishFromStorage(); });
    await act(async () => { await result.current.handleUpload([new File(["img"], "new.png", { type: "image/png" })]); });
    expect(JSON.parse(m.csrf.mock.calls.find(([url]) => url === "/api/images/publish-from-storage")![1].body)).toMatchObject({ storageNodeId: "read-only", relativePath: "existing/image.png" });
    const body = m.csrf.mock.calls.find(([url]) => url === "/api/images/upload")![1].body as FormData;
    expect([body.get("storageNodeId"), body.get("relativePath"), body.get("album")]).toEqual(["writable", "incoming", "new"]);
  });

  it("S4B-P2-8: a page of media is indexed and stale rows removed before either next page is fetched", async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: `f${i}`, name: "img.png", relativePath: `docs/${i}.png`, storageNodeId: node.id, mimeType: "image/png" }));
    // The page is written (in one statement since S3-6) before the next one is read.
    db.fileEntry.findMany.mockResolvedValueOnce(rows).mockImplementationOnce(async () => { expect(db.$queryRaw.mock.calls[0]![0].values).toEqual(expect.arrayContaining(rows.map(row => row.id))); return []; })
      .mockResolvedValueOnce(rows).mockImplementationOnce(async () => { expect(db.mediaItem.deleteMany).toHaveBeenCalledOnce(); return []; });
    db.mediaItem.findMany.mockResolvedValue([]); db.mediaItem.deleteMany.mockResolvedValue({ count: 1000 });
    db.$queryRaw.mockResolvedValueOnce(rows.map(() => ({ mediaType: "image" })));
    expect(await scanMediaFromFileEntries()).toMatchObject({ scanned: 1000, upserted: 1000, removed: 1000 });
  });

  it("S4B-P2-9: a readable download drive beyond 200 invisible destinations reaches the form", async () => {
    m.readable.mockResolvedValue(new Set([node.id]));
    db.server.findMany.mockResolvedValueOnce(Array.from({ length: 200 }, (_, i) => ({ id: `hidden${i}`, teamId: "team", storageNode: { ...node, id: "hidden" } })))
      .mockResolvedValueOnce([{ ...server, name: "visible", agentFileShares: [] }]);
    const page = await DownloadsPage();
    const client = page.props.children.find((c: ReactElement) => c.type === DownloadsClient);
    expect(client.props.servers.map((s: { id: string }) => s.id)).toEqual([server.id]);
    expect(db.server.findMany.mock.lastCall![0]).toMatchObject({ cursor: { id: "hidden199" }, skip: 1 });
  });

  it("S4B-P2-10: the cursor skips hidden paths and resumes after the last visible job", async () => {
    const rows = Array.from({ length: 204 }, (_, i) => ({ ...job, id: `j${i}`, sourcePath: i === 200 || i === 202 ? "/root/docs" : "/root/hidden" }));
    db.storageNode.findMany.mockResolvedValue(["a", "b"].map(serverId => ({ serverId, basePath: "/root", accessGrants: [{ pathPrefix: serverId === "a" ? "docs" : "target", canRead: true }] })));
    db.syncJob.findMany.mockImplementation(async ({ cursor, take }) => { const start = cursor ? rows.findIndex(row => row.id === cursor.id) + 1 : 0; return rows.slice(start, start + take); });
    const first = await listSyncJobs(actor, { limit: 1 }); expect(first.jobs.map(j => j.id)).toEqual(["j200"]); expect(first.nextCursor).toBe("j200");
    const second = await listSyncJobs(actor, { limit: 1, cursor: first.nextCursor! }); expect(second.jobs.map(j => j.id)).toEqual(["j202"]); expect(second.nextCursor).toBeNull();
  });

  it("S4B-P2-11: the HTTP acknowledgement identifies a persisted SyncLog before transfer begins", async () => {
    m.actor = { ...actor, permissions: [...actor.permissions!, "server:ssh"] };
    db.syncJob.findFirst.mockResolvedValueOnce(job).mockResolvedValueOnce(job).mockResolvedValueOnce(null);
    db.syncJob.updateMany.mockResolvedValue({ count: 1 });
    const response = await runSync(new Request("http://local/api/sync-jobs/job/run", { method: "POST" }), { params: Promise.resolve({ id: job.id }) });
    expect(response.status).toBe(202); const body = await response.json();
    expect(body).toMatchObject({ success: true, jobId: job.id, job: { id: job.id, status: "RUNNING" } });
    expect(db.syncLog.create.mock.lastCall![0].data).toMatchObject({ id: body.runId, status: "RUNNING", syncJobId: job.id });
    expect(db.syncLog.create.mock.invocationCallOrder[0]).toBeLessThan(m.after.mock.invocationCallOrder[0]!); expect(m.remote).not.toHaveBeenCalled();
  });

  it("S5B-P2-7: unsampled interior edits distinguish otherwise identical files; reselecting identical bytes resumes", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const bytes = new Uint8Array(9 * 1024 * 1024), options = { lastModified: 123 };
    const original = new NodeFile([bytes], "same.bin", options), same = new NodeFile([bytes], "same.bin", options);
    bytes[2 * 1024 * 1024 + 17] = 1;
    const different = new NodeFile([bytes], "same.bin", options);
    const [a, b, c] = await Promise.all([original, same, different].map(f => uploadContentFingerprint(f as unknown as Blob)));
    expect(a).toMatch(/^[a-f0-9]{64}$/); expect(b).toBe(a); expect(c).not.toBe(a);
  });
});
