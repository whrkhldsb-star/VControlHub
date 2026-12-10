/**
 * Fable UX audit, wave 1A — regression tests for the storage / sync / shares / media findings.
 *
 *   S3-P0-1  a one-way MIRROR job deleted on the target with "delete orphans" unchecked
 *   S3-P1-1  an SFTP node could be saved without the server its SSH credentials come from
 *   S3-P1-2  a directory sync filled the recycle bin with files removed outside the hub, and those rows
 *            then refused every upload / new folder / move of the same name
 *   S3-P1-3  >30 small files a minute hit the per-address write limit and failed for good
 *   S3-P1-4  the Image Bed allowed 5 pictures a minute, with no retry
 *   S3-P1-5  the Shares file picker made links that never expire and have no password
 *   S3-P1-6  media scan, file search and folder shares only knew folders that had been opened
 *   S3-P1-7  a storage node could not be removed until its files were deleted
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), deleteMany: vi.fn(),
    updateMany: vi.fn(), update: vi.fn(), create: vi.fn(), createMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    fileEntry: model(), storageNode: model(), shareLink: model(), mediaItem: model(), userStorageAccess: model(),
  };
});
const tree = vi.hoisted(() => ({
  /** Folder -> names of its sub-folders, as the storage itself has them. */
  folders: new Map<string, string[]>(),
  synced: [] as string[],
  failing: new Set<string>(),
  csrf: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: tree.csrf }));
// The recursive index walks with the file manager's own one-folder syncs; here a folder map stands in for the disk.
vi.mock("@/lib/storage/local-sync", () => ({
  getLocalSyncNode: vi.fn(async (id: string) => ({ id, name: id, driver: "LOCAL", basePath: "/srv/files" })),
  syncLocalDirectoryEntries: vi.fn(async ({ relativePath }: { relativePath?: string }) => {
    const dir = relativePath ?? "";
    tree.synced.push(dir);
    if (tree.failing.has(dir)) return { synced: 0, created: 0, updated: 0, deleted: 0, errors: [`Reading ${dir} failed`] };
    return { synced: 1, created: (tree.folders.get(dir) ?? []).length, updated: 0, deleted: 0, errors: [] };
  }),
}));
vi.mock("@/lib/storage/directory-index", () => ({
  readDirectoryIndex: vi.fn(async function* (_nodeId: string, directory: string) {
    yield (tree.folders.get(directory) ?? []).map((name) => ({
      id: `${directory}/${name}`, relativePath: directory ? `${directory}/${name}` : name, isDeleted: false, name,
      entryType: "DIRECTORY", mimeType: "inode/directory", size: null, storageVersion: null, checksumSha256: null,
      updatedAt: new Date(0), deletedAgentRoot: null,
    }));
  }),
}));

import { ApiError } from "@/lib/http/api-client-error";
import { ConflictError } from "@/lib/errors";
import {
  IMAGE_BED_UPLOAD_IP_CEILING, IMAGE_BED_UPLOAD_LIMIT, IMAGE_UPLOAD_LIMIT, GENERAL_WRITE_LIMIT, rateLimitResponse,
  STORAGE_SMALL_UPLOAD_IP_CEILING, STORAGE_SMALL_UPLOAD_LIMIT, withUserRateLimit,
} from "@/lib/http/rate-limit-presets";
import { effectiveDeleteOrphans } from "@/lib/sync/bidirectional";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { releaseStaleTombstones } from "@/lib/storage/recycled-backing";
import { createStorageNodeSchema } from "@/lib/storage/schema";
import { deleteStorageNode } from "@/lib/storage/service-nodes";
import { resolveStorageSshCredentials } from "@/lib/storage/ssh-credentials";
import {
  isUnboundTombstone, removeEmptyTombstones, removeMissingIndexRows, shouldReviveTombstone, TOMBSTONE_REVIVE_SKEW_MS,
} from "@/lib/storage/sync-reconcile";
import { createRecursiveIndexBudget, indexStorageNodes, indexStorageTree } from "@/lib/storage/recursive-index";
import { scanMediaFromFileEntries } from "@/lib/media/service";
import {
  RATE_LIMIT_MAX_RETRIES, RATE_LIMIT_MAX_WAIT_MS, RATE_LIMIT_MIN_WAIT_MS, rateLimitRetryDelayMs, withRateLimitRetry,
} from "@/components/storage/rate-limit-retry";
import { StorageUploadQueue } from "@/components/storage/storage-upload-queue";
import {
  DEFAULT_SHARE_POLICY, SHARE_PICKER_DEFAULT_EXPIRY_HOURS, sharePolicyPayload,
} from "@/app/shares/share-policy-fields";

const source = (relative: string) => readFileSync(path.join(process.cwd(), relative), "utf8");
const tooMany = (retryAfterMs?: number) => new ApiError(429, { code: "RATE_LIMITED", message: "Too many requests", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });

beforeEach(() => {
  vi.clearAllMocks();
  tree.folders.clear();
  tree.synced.length = 0;
  tree.failing.clear();
});

describe("S3-P0-1 one-way mirror only deletes on the target when asked to", () => {
  it("leaves the target's extra files alone when delete orphans is off, for MIRROR too", () => {
    expect(effectiveDeleteOrphans("MIRROR", false)).toBe(false);
    expect(effectiveDeleteOrphans("mirror", false)).toBe(false);
    expect(effectiveDeleteOrphans("ONE_WAY", false)).toBe(false);
  });

  it("still deletes when the job says so, and never for a two-way merge", () => {
    expect(effectiveDeleteOrphans("MIRROR", true)).toBe(true);
    expect(effectiveDeleteOrphans("ONE_WAY", true)).toBe(true);
    expect(effectiveDeleteOrphans("BIDIRECTIONAL", true)).toBe(false);
  });
});

describe("S3-P1-1 an SFTP node needs the server its SSH credentials come from", () => {
  const sftp = { name: "Remote disk", driver: "SFTP" as const, basePath: "/data", host: "203.0.113.9" };

  it("refuses an SFTP node described by a remote host alone", () => {
    const parsed = createStorageNodeSchema.safeParse(sftp);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path.join("."))).toContain("serverId");
  });

  it("accepts it once a server is bound, and leaves LOCAL nodes alone", () => {
    expect(createStorageNodeSchema.safeParse({ ...sftp, serverId: "srv_1" }).success).toBe(true);
    expect(createStorageNodeSchema.safeParse({ name: "Local disk", driver: "LOCAL", basePath: "/srv/files" }).success).toBe(true);
  });

  it("says a legacy unbound node has no credentials instead of a bare missing-key error", () => {
    const connect = () => resolveStorageSshCredentials({ host: "203.0.113.9", port: 22, username: "root", hostKeySha256: null, server: null });
    expect(connect).toThrow();
    let message = "";
    try { connect(); } catch (error) { message = (error as Error).message; }
    expect(message).not.toMatch(/missing ssh key/i);
    expect(message.length).toBeGreaterThan(20);
  });
});

describe("S3-P1-2 a directory sync no longer fills the recycle bin, and stale rows stop blocking writes", () => {
  const rowAt = new Date("2026-01-01T00:00:00Z");
  let root = "";
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "fable-w1a-"));
    await mkdir(path.join(root, "docs"), { recursive: true });
    await writeFile(path.join(root, "docs", "recycled.txt"), "still here");
  });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });
  const localNode = () => ({ id: "node", driver: "LOCAL", basePath: root, host: null, port: null, username: null, hostKeySha256: null, server: null });

  it("removes the index row of a file that is gone instead of sending it to the recycle bin", async () => {
    const fileEntry = { deleteMany: vi.fn().mockResolvedValue({ count: 2 }), updateMany: vi.fn() };
    const stale = [
      { id: "a", relativePath: "logs/a.log", entryType: "FILE", updatedAt: rowAt },
      { id: "b", relativePath: "logs/b.log", entryType: "FILE", updatedAt: rowAt },
    ];

    const result = await removeMissingIndexRows({ storageNodeId: "node", stale, listedAt: new Date(), db: { fileEntry } as never });

    expect(result).toEqual({ deleted: 2, retained: 0 });
    expect(fileEntry.updateMany).not.toHaveBeenCalled();
    const where = fileEntry.deleteMany.mock.calls[0]![0].where;
    // Only live rows as they were read, and never one with saved versions or indexed children.
    expect(where).toMatchObject({ storageNodeId: "node", isDeleted: false, versions: { none: {} }, children: { none: {} } });
    expect(where.OR).toEqual(stale.map((row) => ({ id: row.id, updatedAt: row.updatedAt })));
  });

  it("drops what is indexed below a folder that is gone, and reports rows it had to keep", async () => {
    const fileEntry = { deleteMany: vi.fn().mockResolvedValueOnce({ count: 7 }).mockResolvedValueOnce({ count: 0 }) };
    const listedAt = new Date();

    const result = await removeMissingIndexRows({
      storageNodeId: "node", listedAt, db: { fileEntry } as never,
      stale: [{ id: "d", relativePath: "old", entryType: "DIRECTORY", updatedAt: rowAt }],
    });

    expect(fileEntry.deleteMany.mock.calls[0]![0].where).toMatchObject({
      storageNodeId: "node", isDeleted: false, updatedAt: { lt: listedAt }, relativePath: { startsWith: "old/" },
    });
    expect(result).toEqual({ deleted: 0, retained: 1 });
  });

  it("clears recycle-bin rows that hold nothing, and only those no hub delete bound to a root", async () => {
    const fileEntry = { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) };

    const removed = await removeEmptyTombstones({
      storageNodeId: "node", db: { fileEntry } as never,
      empty: [
        { id: "legacy", relativePath: "logs/old.log", entryType: "FILE", updatedAt: rowAt, deletedAgentRoot: null },
        // Deleted in the hub and bound to its root: never touched, whatever the listing says.
        { id: "bound", relativePath: "logs/kept.log", entryType: "FILE", updatedAt: rowAt, deletedAgentRoot: "v2:root" },
        // A row whose binding was not read is not known to be unbound.
        { id: "unknown", relativePath: "logs/x.log", entryType: "FILE", updatedAt: rowAt } as never,
      ],
    });

    expect(removed).toBe(1);
    expect(fileEntry.deleteMany).toHaveBeenCalledTimes(1);
    expect(fileEntry.deleteMany).toHaveBeenCalledWith({
      where: {
        storageNodeId: "node", isDeleted: true, deletedAgentRoot: null,
        OR: [{ id: "legacy", updatedAt: rowAt }], versions: { none: {} },
      },
    });
  });

  it("only revives an unbound recycle-bin row for an object written after the row was", () => {
    const row = { isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt };
    const after = rowAt.getTime() + TOMBSTONE_REVIVE_SKEW_MS + 1;
    expect(shouldReviveTombstone(row, after)).toBe(true);
    // A file recycled in the hub stays untouched, so it is older than its row: it stays in the bin.
    expect(shouldReviveTombstone(row, rowAt.getTime() - 60_000)).toBe(false);
    expect(shouldReviveTombstone(row, rowAt.getTime() + TOMBSTONE_REVIVE_SKEW_MS)).toBe(false);
    expect(shouldReviveTombstone(row, null)).toBe(false);
    // A delete the hub bound to its storage root is never revived, whatever the disk says.
    expect(shouldReviveTombstone({ ...row, deletedAgentRoot: "v2:root" }, after)).toBe(false);
    expect(shouldReviveTombstone({ ...row, isDeleted: false }, after)).toBe(false);
    expect(isUnboundTombstone(row)).toBe(true);
    expect(isUnboundTombstone({ isDeleted: true, deletedAgentRoot: "v2:root" })).toBe(false);
  });

  it("releases a stale recycle-bin row whose file is gone, and keeps one whose bytes are still there", async () => {
    db.fileEntry.findMany.mockResolvedValueOnce([
      { id: "gone", relativePath: "docs/gone.txt", entryType: "FILE", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt },
      { id: "kept", relativePath: "docs/recycled.txt", entryType: "FILE", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt },
    ]);
    db.fileEntry.deleteMany.mockResolvedValue({ count: 1 });

    const released = await releaseStaleTombstones({ storageNode: localNode(), relativePath: "docs/gone.txt" });

    expect(released).toBe(1);
    // Rows a hub delete bound to its root are not even candidates.
    expect(db.fileEntry.findMany.mock.calls[0]![0].where).toMatchObject({ storageNodeId: "node", isDeleted: true, deletedAgentRoot: null });
    expect(db.fileEntry.deleteMany).toHaveBeenCalledTimes(1);
    expect(db.fileEntry.deleteMany.mock.calls[0]![0].where).toMatchObject({
      id: "gone", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt, versions: { none: {} },
    });
  });

  it("releases nothing when the storage root itself is not there (a disk not mounted)", async () => {
    db.fileEntry.findMany.mockResolvedValueOnce([
      { id: "gone", relativePath: "docs/gone.txt", entryType: "FILE", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt },
    ]);

    const released = await releaseStaleTombstones({
      storageNode: { ...localNode(), basePath: path.join(root, "not-mounted") }, relativePath: "docs/gone.txt",
    });

    expect(released).toBe(0);
    expect(db.fileEntry.deleteMany).not.toHaveBeenCalled();
  });

  it("lets a write through once the stale row is released: upload, new folder, move and copy share this guard", async () => {
    db.fileEntry.findFirst.mockResolvedValueOnce({ id: "gone" }).mockResolvedValueOnce(null);
    db.storageNode.findUnique.mockResolvedValueOnce(localNode());
    db.fileEntry.findMany.mockResolvedValueOnce([
      { id: "gone", relativePath: "docs/gone.txt", entryType: "FILE", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt },
    ]);
    db.fileEntry.deleteMany.mockResolvedValue({ count: 1 });

    await expect(assertNotRecycled("node", "docs/gone.txt", "write", "LOCAL")).resolves.toBeUndefined();
    expect(db.fileEntry.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("still refuses a write over a file that was really recycled in the hub, and never releases on a read", async () => {
    // The row holds bytes that are still on disk: nothing is released, the destination stays reserved.
    db.fileEntry.findFirst.mockResolvedValue({ id: "kept" });
    db.storageNode.findUnique.mockResolvedValueOnce(localNode());
    db.fileEntry.findMany.mockResolvedValueOnce([
      { id: "kept", relativePath: "docs/recycled.txt", entryType: "FILE", isDeleted: true, deletedAgentRoot: null, updatedAt: rowAt },
    ]);

    await expect(assertNotRecycled("node", "docs/recycled.txt", "write", "LOCAL")).rejects.toBeInstanceOf(ConflictError);
    expect(db.fileEntry.deleteMany).not.toHaveBeenCalled();

    db.storageNode.findUnique.mockClear();
    await expect(assertNotRecycled("node", "docs/recycled.txt", "read", "LOCAL")).rejects.toThrow();
    expect(db.storageNode.findUnique).not.toHaveBeenCalled();
  });

  it("no directory sync writes isDeleted for a file it found missing any more", () => {
    for (const file of ["src/lib/storage/local-sync.ts", "src/lib/storage/sftp-sync.ts", "src/lib/storage/sftp-stale-inventory.ts"]) {
      const code = source(file);
      expect(code, file).toContain("removeMissingIndexRows");
      expect(code, file).not.toMatch(/data:\s*\{\s*isDeleted:\s*true/);
    }
  });
});

describe("S3-P1-3 small-file uploads: a per-user limit and a queue that waits out 429", () => {
  beforeEach(() => { vi.stubEnv("REDIS_URL", ""); });
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

  it("gives small uploads their own budget, far above the general write limit, counted per user", async () => {
    expect(STORAGE_SMALL_UPLOAD_LIMIT.maxRequests).toBeGreaterThanOrEqual(300);
    expect(STORAGE_SMALL_UPLOAD_LIMIT.maxRequests).toBeGreaterThan(GENERAL_WRITE_LIMIT.maxRequests * 5);
    expect(STORAGE_SMALL_UPLOAD_IP_CEILING.maxRequests).toBeGreaterThanOrEqual(STORAGE_SMALL_UPLOAD_LIMIT.maxRequests);

    const limit = { maxRequests: 2, windowMs: 60_000, bucketKey: `fable-w1a-${Date.now()}-${Math.random()}` };
    expect((await withUserRateLimit("alice", limit)).allowed).toBe(true);
    expect((await withUserRateLimit("alice", limit)).allowed).toBe(true);
    const refused = await withUserRateLimit("alice", limit);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterMs).toBeGreaterThan(0);
    // Someone else behind the same address is not held to alice's count.
    expect((await withUserRateLimit("bob", limit)).allowed).toBe(true);
  });

  it("the upload route checks the user's limit before it reads the body", () => {
    const route = source("src/app/api/storage/local/route.ts");
    expect(route).toContain("withUserRateLimit(session.userId, STORAGE_SMALL_UPLOAD_LIMIT)");
    expect(route).toContain("rateLimit: STORAGE_SMALL_UPLOAD_IP_CEILING");
    expect(route).not.toContain("rateLimit: GENERAL_WRITE_LIMIT");
    expect(route.indexOf("withUserRateLimit(session.userId")).toBeLessThan(route.indexOf("return handlePost(request, session, locale)"));
  });

  it("a 429 says how long to wait in the header and in the body a parsed error keeps", async () => {
    const response = rateLimitResponse(2_500);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("3");
    expect(await response.json()).toMatchObject({ code: "RATE_LIMITED", retryAfterMs: 2_500 });
  });

  it("waits as long as the server asked, within a floor and a cap", () => {
    expect(rateLimitRetryDelayMs({ retryAfterMs: 4_000 }, 0)).toBe(4_000);
    expect(rateLimitRetryDelayMs({ retryAfterMs: 0 }, 0)).toBe(RATE_LIMIT_MIN_WAIT_MS);
    expect(rateLimitRetryDelayMs({ retryAfterMs: 10 * 60_000 }, 0)).toBe(RATE_LIMIT_MAX_WAIT_MS);
    expect(rateLimitRetryDelayMs({ retryAfterHeader: "7" }, 0)).toBe(7_000);
    expect(rateLimitRetryDelayMs({ retryAfterHeader: new Date(1_000_000 + 9_000).toUTCString() }, 0, 1_000_000)).toBe(9_000);
    // No hint at all: doubling backoff, still capped.
    expect(rateLimitRetryDelayMs(null, 0)).toBe(2_000);
    expect(rateLimitRetryDelayMs(null, 2)).toBe(8_000);
    expect(rateLimitRetryDelayMs(null, 20)).toBe(RATE_LIMIT_MAX_WAIT_MS);
  });

  it("retries a 429 and nothing else, and gives up after the retry budget", async () => {
    const waits: number[] = [];
    const delay = vi.fn(async (ms: number) => { waits.push(ms); });

    const send = vi.fn().mockRejectedValueOnce(tooMany(3_000)).mockRejectedValueOnce(tooMany()).mockResolvedValue("stored");
    await expect(withRateLimitRetry(send, { delay })).resolves.toBe("stored");
    expect(send).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([3_000, 4_000]);

    const denied = vi.fn().mockRejectedValue(new ApiError(403, { message: "No access" }));
    await expect(withRateLimitRetry(denied, { delay })).rejects.toMatchObject({ status: 403 });
    expect(denied).toHaveBeenCalledTimes(1);

    const always = vi.fn().mockRejectedValue(tooMany(1_000));
    await expect(withRateLimitRetry(always, { delay })).rejects.toMatchObject({ status: 429 });
    expect(always).toHaveBeenCalledTimes(RATE_LIMIT_MAX_RETRIES + 1);
  });

  it("the upload queue sends a rate-limited small file again instead of failing it", async () => {
    vi.useFakeTimers();
    tree.csrf.mockRejectedValueOnce(tooMany(1_000)).mockResolvedValue({ relativePath: "docs/a.txt", size: 3 });
    const queue = new StorageUploadQueue();

    queue.enqueue([{ file: new File(["abc"], "a.txt"), path: "docs/a.txt" }], "node");
    await vi.advanceTimersByTimeAsync(0);
    // Refused once: the item waits, with a notice, and can still be paused or cancelled.
    expect(queue.getSnapshot()[0]).toMatchObject({ state: "uploading", notice: "storageUpload.rateLimited" });
    expect(tree.csrf).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(tree.csrf).toHaveBeenCalledTimes(2);
    expect(queue.getSnapshot()[0]).toMatchObject({ state: "success", percent: 100 });
    expect(queue.getSnapshot()[0]!.notice).toBeUndefined();
    expect(queue.getSnapshot()[0]!.error).toBeUndefined();
    queue.dispose();
  });

  it("a rate-limit wait can be paused, and resuming sends the file", async () => {
    vi.useFakeTimers();
    tree.csrf.mockRejectedValueOnce(tooMany(30_000)).mockResolvedValue({ relativePath: "docs/b.txt", size: 3 });
    const queue = new StorageUploadQueue();

    const [id] = queue.enqueue([{ file: new File(["abc"], "b.txt"), path: "docs/b.txt" }], "node");
    await vi.advanceTimersByTimeAsync(0);
    queue.pause(id!);
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getSnapshot()[0]).toMatchObject({ state: "paused" });
    expect(queue.getSnapshot()[0]!.notice).toBeUndefined();

    queue.resume(id!);
    await vi.advanceTimersByTimeAsync(0);
    expect(tree.csrf).toHaveBeenCalledTimes(2);
    expect(queue.getSnapshot()[0]).toMatchObject({ state: "success" });
    queue.dispose();
  });
});

describe("S3-P1-4 Image Bed uploads: 60 a minute per user, and the page retries a 429", () => {
  it("raises the upload budget and counts it per user, not per address", () => {
    expect(IMAGE_BED_UPLOAD_LIMIT.maxRequests).toBeGreaterThanOrEqual(60);
    expect(IMAGE_BED_UPLOAD_LIMIT.maxRequests).toBeGreaterThan(IMAGE_UPLOAD_LIMIT.maxRequests);
    expect(IMAGE_BED_UPLOAD_LIMIT.bucketKey).not.toBe(STORAGE_SMALL_UPLOAD_LIMIT.bucketKey);
    expect(IMAGE_BED_UPLOAD_IP_CEILING.maxRequests).toBeGreaterThanOrEqual(IMAGE_BED_UPLOAD_LIMIT.maxRequests);

    const route = source("src/app/api/images/upload/route.ts");
    expect(route).toContain("withUserRateLimit(session.userId, IMAGE_BED_UPLOAD_LIMIT)");
    expect(route).toContain("rateLimit: IMAGE_BED_UPLOAD_IP_CEILING");
    expect(route).not.toContain("rateLimit: IMAGE_UPLOAD_LIMIT");
    // Token uploads keep their literal permission list (rbac:audit reads it from the route file).
    expect(route).toContain('optionalTokenPermissions: ["storage:write"]');
  });

  it("the page's upload goes through the 429 retry", () => {
    const hook = source("src/app/image-bed/use-image-bed-actions.ts");
    expect(hook).toMatch(/withRateLimitRetry\(\s*\(\) => csrfFetch\("\/api\/images\/upload"/);
    expect(hook).toContain("imageBedPage.queue.rateLimited");
  });
});

describe("S3-P1-5 links made in the Shares file picker carry an expiry, and can carry a password and a limit", () => {
  it("defaults to 24 hours instead of a link that never expires", () => {
    expect(SHARE_PICKER_DEFAULT_EXPIRY_HOURS).toBe(24);
    expect(sharePolicyPayload(DEFAULT_SHARE_POLICY)).toEqual({ ok: true, payload: { expiresInHours: 24 } });
  });

  it("never expires only when that is what was chosen", () => {
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "never" })).toEqual({ ok: true, payload: {} });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "168" })).toEqual({ ok: true, payload: { expiresInHours: 168 } });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "custom", customHours: "36" })).toEqual({ ok: true, payload: { expiresInHours: 36 } });
  });

  it("sends the password and the download limit when they are set", () => {
    expect(sharePolicyPayload({ expiry: "24", customHours: "", password: "s3cret", maxDownloads: "5" }))
      .toEqual({ ok: true, payload: { expiresInHours: 24, password: "s3cret", maxDownloads: 5 } });
  });

  it("refuses what the API would refuse, before any link is created", () => {
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "custom", customHours: "" })).toMatchObject({ ok: false, errorKey: "sharesPage.picker.customHoursInvalid" });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "custom", customHours: "0" })).toMatchObject({ ok: false });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, expiry: "custom", customHours: String(24 * 3650 + 1) })).toMatchObject({ ok: false });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, password: "   " })).toMatchObject({ ok: false, errorKey: "sharesPage.picker.passwordBlank" });
    expect(sharePolicyPayload({ ...DEFAULT_SHARE_POLICY, maxDownloads: "1.5" })).toMatchObject({ ok: false, errorKey: "sharesPage.picker.maxDownloadsInvalid" });
  });

  it("the picker sends the policy with every link it creates", () => {
    const picker = source("src/app/shares/share-file-picker.tsx");
    expect(picker).toContain("sharePolicyPayload(policy)");
    expect(picker).toContain("...linkPolicy,");
    expect(picker).toContain("<SharePolicyFields");
  });
});

describe("S3-P1-6 folders are indexed with their subfolders, within bounds, and a partial index is reported", () => {
  const node = { id: "node", driver: "LOCAL" };
  const plant = (folders: Record<string, string[]>) => { for (const [dir, names] of Object.entries(folders)) tree.folders.set(dir, names); };

  it("indexes folders nobody opened, breadth first", async () => {
    plant({ "": ["photos", "docs"], photos: ["2024", "2025"], "photos/2025": ["trip"] });

    const result = await indexStorageTree({ node });

    expect(tree.synced).toEqual(["", "photos", "docs", "photos/2024", "photos/2025", "photos/2025/trip"]);
    expect(result).toMatchObject({ directories: 6, partial: false, reasons: [], errorCount: 0 });
  });

  it("starts at the folder asked for", async () => {
    plant({ "": ["photos", "docs"], photos: ["2024"] });

    await indexStorageTree({ node, relativePath: "photos" });

    expect(tree.synced).toEqual(["photos", "photos/2024"]);
  });

  it("stops at the folder limit and says the index is partial", async () => {
    plant({ "": ["a", "b", "c"], a: ["a1"], b: ["b1"] });

    const result = await indexStorageTree({ node, limits: { maxDirectories: 3 } });

    // The shallow folders came first; what the limit cut off is the deepest part.
    expect(tree.synced).toEqual(["", "a", "b"]);
    expect(result).toMatchObject({ directories: 3, partial: true, reasons: ["directoryLimit"] });
  });

  it("stops at the depth limit and at the time limit, and says so", async () => {
    plant({ "": ["a"], a: ["b"], "a/b": ["c"] });
    const shallow = await indexStorageTree({ node, limits: { maxDepth: 1 } });
    expect(tree.synced).toEqual(["", "a"]);
    expect(shallow).toMatchObject({ partial: true, reasons: ["depthLimit"] });

    tree.synced.length = 0;
    const expired = await indexStorageTree({ node, budget: { ...createRecursiveIndexBudget(), deadline: Date.now() - 1 } });
    expect(tree.synced).toEqual([]);
    expect(expired).toMatchObject({ directories: 0, partial: true, reasons: ["timeLimit"] });
  });

  it("goes on past a folder that cannot be listed, and reports it", async () => {
    plant({ "": ["broken", "fine"], broken: ["never"], fine: ["deep"] });
    tree.failing.add("broken");

    const result = await indexStorageTree({ node });

    expect(tree.synced).toEqual(["", "broken", "fine", "fine/deep"]);
    expect(result).toMatchObject({ partial: true, reasons: ["errors"], errorCount: 1, errors: ["Reading broken failed"] });
  });

  it("lists only what an access grant lets the session read", async () => {
    plant({ "": ["team-a", "team-b"], "team-a": ["reports"], "team-b": ["secret"] });

    await indexStorageTree({ node, readable: { nodesWithoutGrants: [], grantRules: [{ storageNodeId: "node", pathPrefix: "team-a" }] } });

    expect(tree.synced).toEqual(["team-a", "team-a/reports"]);
  });

  it("shares one budget over several nodes", async () => {
    plant({ "": ["a", "b"] });

    const result = await indexStorageNodes({ nodes: [{ id: "one", driver: "LOCAL" }, { id: "two", driver: "LOCAL" }], limits: { maxDirectories: 4 } });

    expect(result).toMatchObject({ nodes: 2, directories: 4, partial: true, reasons: ["directoryLimit"] });
  });

  it("the media scan indexes subfolders first and returns how far it got", async () => {
    plant({ "": ["photos"], photos: ["2025"] });
    db.storageNode.findMany.mockResolvedValue([{ id: "node", driver: "LOCAL" }]);
    db.fileEntry.findMany.mockResolvedValue([]);
    db.mediaItem.findMany.mockResolvedValue([]);

    const scan = await scanMediaFromFileEntries("user", null, { indexFolders: true });

    expect(tree.synced).toEqual(["", "photos", "photos/2025"]);
    expect(scan.indexing).toMatchObject({ nodes: 1, directories: 3, partial: false });
    // The folders are indexed before the first page of media candidates is read.
    expect(db.storageNode.findMany.mock.invocationCallOrder[0]).toBeLessThan(db.fileEntry.findMany.mock.invocationCallOrder[0]!);

    tree.synced.length = 0;
    const plain = await scanMediaFromFileEntries("user", null);
    expect(tree.synced).toEqual([]);
    // No indexing without the option; the scan now also reports what it created and changed (S3-6).
    expect(plain).toMatchObject({ scanned: 0, upserted: 0, removed: 0, created: 0, updated: 0 });
    expect(plain).not.toHaveProperty("indexing");
  });

  it("the scan route, the search page and folder shares all go through the bounded indexer and say when it is partial", () => {
    expect(source("src/app/api/media/route.ts")).toContain("scanMediaFromFileEntries(session.userId, session, { indexFolders })");
    expect(source("src/app/media/media-scan-button.tsx")).toContain("mediaScanButton.partialLimit");
    expect(source("src/app/files/unified-file-search.tsx")).toContain("<IndexCoverageNotice");
    const action = source("src/app/files/reindex-folder-action.ts");
    expect(action).toContain('requirePermission("storage:read")');
    expect(action).toContain("indexStorageTree(");
    const shares = source("src/lib/share-link/service.ts");
    expect(shares).toContain("indexShareDirectoryTree(");
    expect(source("src/app/shares/share-file-picker.tsx")).toContain("sharesPage.picker.indexPartial");
  });
});

describe("S3-P1-7 removing a non-default node is an unmount: its index goes, its files stay", () => {
  beforeEach(() => {
    db.$transaction.mockImplementation(async (run: (tx: typeof db) => unknown) => run(db));
    db.$queryRaw.mockResolvedValue([]);
  });

  it("removes a node that still has indexed files, dropping index rows only", async () => {
    db.storageNode.findFirst.mockResolvedValue({ id: "n", isDefault: false, serverId: null, agentFileShare: null });
    db.shareLink.count.mockResolvedValue(0);
    db.fileEntry.deleteMany.mockResolvedValue({ count: 1_208 });
    db.mediaItem.deleteMany.mockResolvedValue({ count: 3 });
    db.storageNode.deleteMany.mockResolvedValue({ count: 1 });

    await expect(deleteStorageNode("n")).resolves.toEqual({ deleted: true, removedIndexEntries: 1_208 });

    // Never asked how many files are left: that used to be the refusal.
    expect(db.fileEntry.count).not.toHaveBeenCalled();
    expect(db.fileEntry.deleteMany).toHaveBeenCalledWith({ where: { storageNodeId: "n" } });
    expect(db.storageNode.deleteMany).toHaveBeenCalledWith({ where: { id: "n", isDefault: false } });
  });

  it("does not drop a node that still has share links someone may be using", async () => {
    db.storageNode.findFirst.mockResolvedValue({ id: "n", isDefault: false, serverId: null, agentFileShare: null });
    db.shareLink.count.mockResolvedValue(2);
    db.shareLink.findMany.mockResolvedValue([{ name: "Quarterly report", path: "reports/q3.pdf" }, { name: null, path: "public" }]);

    await expect(deleteStorageNode("n")).rejects.toThrow(/Quarterly report|public/);
    expect(db.fileEntry.deleteMany).not.toHaveBeenCalled();
    expect(db.storageNode.deleteMany).not.toHaveBeenCalled();
  });

  it("still refuses the default node", async () => {
    db.storageNode.findFirst.mockResolvedValue({ id: "n", isDefault: true, serverId: null, agentFileShare: null });

    await expect(deleteStorageNode("n")).rejects.toThrow();
    expect(db.fileEntry.deleteMany).not.toHaveBeenCalled();
  });
});
