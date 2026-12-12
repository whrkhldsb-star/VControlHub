import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  post: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/http/api-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/http/api-client")>(),
  api: { post: tree.post },
}));

import { ApiError } from "@/lib/http/api-client-error";
import { GENERAL_WRITE_LIMIT, rateLimitResponse, STORAGE_SMALL_UPLOAD_IP_CEILING, STORAGE_SMALL_UPLOAD_LIMIT, withUserRateLimit } from "@/lib/http/rate-limit-presets";
import {
  RATE_LIMIT_MAX_RETRIES, RATE_LIMIT_MAX_WAIT_MS, RATE_LIMIT_MIN_WAIT_MS, rateLimitRetryDelayMs, withRateLimitRetry,
} from "@/components/storage/rate-limit-retry";
import { StorageUploadQueue } from "@/components/storage/storage-upload-queue";

const source = (relative: string) => readFileSync(path.join(process.cwd(), relative), "utf8");
const tooMany = (retryAfterMs?: number) => new ApiError(429, { code: "RATE_LIMITED", message: "Too many requests", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });

beforeEach(() => {
  vi.clearAllMocks();
  tree.folders.clear();
  tree.synced.length = 0;
  tree.failing.clear();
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
    tree.post.mockRejectedValueOnce(tooMany(1_000)).mockResolvedValue({ relativePath: "docs/a.txt", size: 3 });
    const queue = new StorageUploadQueue();

    queue.enqueue([{ file: new File(["abc"], "a.txt"), path: "docs/a.txt" }], "node");
    await vi.advanceTimersByTimeAsync(0);
    // Refused once: the item waits, with a notice, and can still be paused or cancelled.
    expect(queue.getSnapshot()[0]).toMatchObject({ state: "uploading", notice: "storageUpload.rateLimited" });
    expect(tree.post).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(tree.post).toHaveBeenCalledTimes(2);
    expect(queue.getSnapshot()[0]).toMatchObject({ state: "success", percent: 100 });
    expect(queue.getSnapshot()[0]!.notice).toBeUndefined();
    expect(queue.getSnapshot()[0]!.error).toBeUndefined();
    queue.dispose();
  });

  it("a rate-limit wait can be paused, and resuming sends the file", async () => {
    vi.useFakeTimers();
    tree.post.mockRejectedValueOnce(tooMany(30_000)).mockResolvedValue({ relativePath: "docs/b.txt", size: 3 });
    const queue = new StorageUploadQueue();

    const [id] = queue.enqueue([{ file: new File(["abc"], "b.txt"), path: "docs/b.txt" }], "node");
    await vi.advanceTimersByTimeAsync(0);
    queue.pause(id!);
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getSnapshot()[0]).toMatchObject({ state: "paused" });
    expect(queue.getSnapshot()[0]!.notice).toBeUndefined();

    queue.resume(id!);
    await vi.advanceTimersByTimeAsync(0);
    expect(tree.post).toHaveBeenCalledTimes(2);
    expect(queue.getSnapshot()[0]).toMatchObject({ state: "success" });
    queue.dispose();
  });
});
