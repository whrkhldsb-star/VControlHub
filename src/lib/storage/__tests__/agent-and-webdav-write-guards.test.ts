// @vitest-environment jsdom
import { spawnSync } from "node:child_process";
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
vi.mock("@/lib/auth/api-guard", () => ({ withApiRoute: async (req: Request, options: { bodySchema?: { parse: (body: unknown) => unknown } }, handle: (ctx: unknown) => Promise<Response>) =>
  handle({ session: m.actor, body: options.bodySchema?.parse(await req.json()) }) }));
vi.mock("@/lib/auth/api-token-verification", () => ({ verifyApiToken: m.token }));
vi.mock("@/lib/auth/owner-session", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/auth/owner-session")>(), loadApiTokenOwnerSession: m.tokenOwner }));
vi.mock("@/lib/storage/mutation-lock", () => ({ lockStorageWrite: m.lock }));
vi.mock("@/lib/storage/fs-backend", async original => ({ ...await original<typeof import("@/lib/storage/fs-backend")>(), readBackingObject: m.shaRead, statBackingObject: m.stat, renameBackingObject: m.rename, deleteBackingObject: m.unlink }));
vi.mock("@/lib/storage/remote-containment", () => ({ resolveStorageRemotePath: async (_node: unknown, path: string) => ({ remotePath: path }) }));
vi.mock("@/lib/storage/sftp-node", () => ({ getSftpNodeConnection: m.node }));
vi.mock("@/lib/storage/archive-access", async original => ({ ...await original<typeof import("@/lib/storage/archive-access")>(), assertNotRecycled: m.recycle }));
vi.mock("@/lib/storage/agent-file-queue", () => ({ getFileChannel: () => ({ id: "share" }), callFileAgent: m.agent }));
vi.mock("@/lib/ssh/client", async original => ({ ...await original<typeof import("@/lib/ssh/client")>(), execRemoteCommand: m.remote, statRemoteEntry: m.remoteStat }));
vi.mock("@/lib/storage/upload-limits", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/storage/upload-limits")>(), freeBytesOn: m.free }));
vi.mock("@/lib/i18n/server-locale", async original => ({ ...await original<typeof import("@/lib/i18n/server-locale")>(), withServerActionLocale: (fn: () => unknown) => fn(), serverT: async () => (k: string) => k }));
vi.mock("@/lib/i18n/translations", async original => ({ ...await original<typeof import("@/lib/i18n/translations")>(), getServerLocale: async () => "en" }));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), after: m.after }));
vi.mock("@/lib/crypto/service", async original => ({ ...await original<typeof import("@/lib/crypto/service")>(), encrypt: () => "encrypted-cleanup" }));

import { POST as sftp } from "@/app/api/storage/sftp-ops/route";
import { renameFileEntry } from "@/lib/files/rename-operation";
import { assertStorageAccess, lockStorageWriteAccess } from "@/lib/storage/access-control";
import { reconcileBufferWrite } from "@/lib/storage/reconcile-buffer-write";
import { createAgentFileClient } from "@/lib/storage/agent-file-client";
import { authenticateWebDavRequest } from "@/lib/webdav/auth";
import { openRepresentation, putConditionsPass } from "@/lib/webdav/representation";
import { supportsWebDavDriver } from "@/lib/webdav/handler-internals";
import { deletionGeneration } from "@/lib/files/deletion-generation";

const actor: SessionPayload = { userId: "user", username: "owner", roles: ["operator"], mustChangePassword: false,
  currentTeamId: "team", permissions: ["share:create", "share:read", "storage:read", "storage:write", "storage:delete"] };
const node = { id: "drive", driver: "SFTP", basePath: "/root", teamId: "team", host: null, port: null, username: null, hostKeySha256: null, server: null };
const src = "docs/Old.txt", dest = "docs/New.txt";
const grant = { id: "grant", pathPrefix: "docs", canRead: true, canWrite: true, canDelete: true, quotaBytes: null, maxFileBytes: null };
const postSftp = (body: Record<string, unknown>) => sftp(new Request("http://local/api/storage/sftp-ops", { method: "POST", body: JSON.stringify({ nodeId: node.id, path: src, ...body }) }));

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
  m.lock.mockResolvedValue({ nodeId: node.id, hasQuotaLock: true, release: m.release, signal: new AbortController().signal, assertHeld: vi.fn() });
  m.remoteStat.mockResolvedValue({ type: "file", size: 3 });
  m.publication.mockResolvedValue(Object.assign(m.release, { assertHeld: vi.fn(), signal: new AbortController().signal }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("AW2 · agent, storage, and WebDAV", () => {
  const linuxGo = process.platform === "linux" && spawnSync("go", ["version"]).status === 0;
  it.skipIf(!linuxGo)("S4A-P1-1: pinned traversal rejects cross-mount descents, including same-device binds", () => {
    const result = spawnSync("go", ["test", "-v", "-run", "^Test(DeletionMountBoundary|RecursiveDeleteRefusesNestedMounts)$", "./..."], { cwd: "agent-files", encoding: "utf8" });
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
    expect(await renameFileEntry(actor, form, (k) => k)).toHaveProperty("error");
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

  it("exposes the same lock loss even for a move with no metered grants", async () => {
    const loss = new AbortController();
    const quotaLock = { nodeId: node.id, hasQuotaLock: false, release: m.release,
      signal: loss.signal, assertHeld: () => loss.signal.throwIfAborted() };
    const decision = await assertStorageAccess({ session: actor, storageNodeId: node.id, relativePath: dest,
      operation: "write", quotaLock, measureMove: vi.fn() });
    expect(decision.signal).toBe(loss.signal);
    const failure = new Error("connection ended");
    loss.abort(failure);
    expect(decision.assertHeld).toThrow(failure);
    await expect(decision.verifyMove!()).rejects.toBe(failure);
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
