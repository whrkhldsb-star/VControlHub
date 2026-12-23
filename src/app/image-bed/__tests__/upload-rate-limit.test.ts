import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
import { IMAGE_BED_UPLOAD_IP_CEILING, IMAGE_BED_UPLOAD_LIMIT, IMAGE_UPLOAD_LIMIT, STORAGE_SMALL_UPLOAD_LIMIT } from "@/lib/http/rate-limit-presets";

const source = (relative: string) => readFileSync(path.join(process.cwd(), relative), "utf8");

beforeEach(() => {
  vi.clearAllMocks();
  tree.folders.clear();
  tree.synced.length = 0;
  tree.failing.clear();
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
    // Token uploads keep their literal permission list (route:verify reads it from the route file).
    expect(route).toContain('optionalTokenPermissions: ["storage:write"]');
  });

  it("the page's upload goes through the 429 retry", () => {
    const hook = source("src/app/image-bed/use-image-bed-upload.ts");
    expect(hook).toMatch(/withRateLimitRetry\(\s*\(\) => api\.post\("\/api\/images\/upload"/);
    expect(hook).toContain("imageBedPage.queue.rateLimited");
  });
});
