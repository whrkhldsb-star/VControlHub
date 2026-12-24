// @vitest-environment jsdom
import { File as NodeFile } from "node:buffer";
import { randomUUID, webcrypto } from "node:crypto";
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
vi.mock("@/lib/auth/owner-session", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/auth/owner-session")>(), loadApiTokenOwnerSession: m.tokenOwner }));
vi.mock("@/lib/storage/mutation-lock", () => ({ lockStorageWrite: m.lock }));
vi.mock("@/lib/storage/fs-backend", async original => ({ ...await original<typeof import("@/lib/storage/fs-backend")>(), readBackingObject: m.shaRead, statBackingObject: m.stat, renameBackingObject: m.rename, deleteBackingObject: m.unlink }));
vi.mock("@/lib/storage/remote-containment", () => ({ resolveStorageRemotePath: async (_node: unknown, path: string) => ({ remotePath: path }) }));
vi.mock("@/lib/storage/agent-file-queue", () => ({ getFileChannel: () => ({ id: "share" }), callFileAgent: m.agent }));
vi.mock("@/lib/ssh/client", async original => ({ ...await original<typeof import("@/lib/ssh/client")>(), execRemoteCommand: m.remote, statRemoteEntry: m.remoteStat }));
vi.mock("@/lib/storage/upload-limits", async original => ({ ...await original<typeof import("@/lib/storage/upload-limits")>(), freeBytesOn: m.free }));
vi.mock("@/lib/crypto/service", async original => ({ ...await original<typeof import("@/lib/crypto/service")>(), encrypt: () => "encrypted-cleanup" }));
import { appendMediaUploadChunk } from "@/lib/upload/service";
import { cleanupMediaUploadTempDir, reserveUploadAssembly } from "@/lib/storage/upload-chunks";
import { UPLOAD_DISK_RESERVE_BYTES } from "@/lib/storage/upload-limits";
import { uploadContentFingerprint } from "@/lib/upload/content-fingerprint";

const actor: SessionPayload = { userId: "user", username: "owner", roles: ["operator"], mustChangePassword: false,
  currentTeamId: "team", permissions: ["share:create", "share:read", "storage:read", "storage:write", "storage:delete"] };
const node = { id: "drive", driver: "SFTP", basePath: "/root", teamId: "team", host: null, port: null, username: null, hostKeySha256: null, server: null };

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
  it("S4B-P1-2: two concurrent assemblers cannot both spend the last free bytes", async () => {
    m.free.mockResolvedValue(UPLOAD_DISK_RESERVE_BYTES + 10);
    const results = await Promise.allSettled([reserveUploadAssembly(8), reserveUploadAssembly(8)]);
    try { expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected"]); }
    finally { for (const r of results) if (r.status === "fulfilled") r.value(); }
    const release = await reserveUploadAssembly(10); release(); release();
    m.free.mockResolvedValue(null); await expect(reserveUploadAssembly(1)).rejects.toHaveProperty("reason", "insufficient_storage");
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
