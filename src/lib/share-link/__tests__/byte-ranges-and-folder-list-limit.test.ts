/**
 * Fable UX audit, Wave 3B: storage, files, downloads, shares, sync, WebDAV and the file Agent.
 *
 * Each block names the finding it pins. The code under test runs for real; only what it reaches outside the
 * process (the database, the lock connection, the network) is stood in for. The same findings are also pinned
 * where their code lives: recycle-bin.test.ts, operation-job.test.ts, move-file-action.test.ts,
 * files-browser-spa.test.tsx, the share route tests and storage/actions.test.ts.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  acquire: vi.fn(),
  csrfFetch: vi.fn(),
  getSyncJob: vi.fn(),
  reach: vi.fn(),
  syncUpdateMany: vi.fn(),
}));

vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
  acquireAdvisoryLock: mocks.acquire,
}));
vi.mock("@/lib/db", () => ({ prisma: { syncJob: { updateMany: mocks.syncUpdateMany } } }));
import * as sharePageCopy from "@/lib/i18n/dictionaries/share-page";
import { requestedShareRange } from "@/lib/share-link/byte-range";
import { SHARE_DIRECTORY_LIST_LIMIT } from "@/lib/share-link/service";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

beforeEach(() => {
  vi.resetAllMocks();
});

describe("S3-P2-7: byte ranges on a shared file", () => {
  const range = (header: string | null, size: number, extra: Record<string, string> = {}) =>
    requestedShareRange(new Request("https://hub.example/api/share/t", { headers: { ...(header === null ? {} : { range: header }), ...extra } }), size);

  it("reads the one range a player asks for", () => {
    expect(range("bytes=0-", 1000)).toEqual({ start: 0, end: 999 });
    expect(range("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(range("bytes=500-", 1000)).toEqual({ start: 500, end: 999 });
    expect(range("bytes=990-5000", 1000)).toEqual({ start: 990, end: 999 });
    // The last bytes, where a film keeps its index.
    expect(range("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    // More than there is: the whole file, which starts at its first byte (and so counts as a download).
    expect(range("bytes=-5000", 1000)).toEqual({ start: 0, end: 999 });
  });

  it("says when a range lies past the end, and serves the whole file for what it does not understand", () => {
    expect(range("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(range("bytes=-0", 1000)).toBe("unsatisfiable");
    expect(range("bytes=0-", 0)).toBe("unsatisfiable");
    for (const whole of [null, "", "bytes=", "bytes=-", "items=0-5", "bytes=0-5,10-15", "bytes=5-2", "bytes=a-b", "bytes=99999999999999999999-"]) {
      expect(range(whole, 1000), String(whole)).toBeNull();
    }
    // No validator to compare an If-Range with.
    expect(range("bytes=500-", 1000, { "if-range": '"etag"' })).toBeNull();
  });

  it("counts a download once: not for a file this browser was counted for, nor for a later range of it", () => {
    const route = source("src/app/api/share/[token]/route.ts");
    expect(route).toContain("const passCovers = viewPass?.covers(share.id, target.targetPath) ?? false;");
    // A later range belongs to a counted download only for the browser that holds its pass. Matching the
    // access log by address and browser name let anyone continue it (FR2-P2-3) and is gone.
    expect(route).not.toContain("delivery.start > 0");
    expect(route).toContain("if (!passCovers) {");
    // The pass is given only after a counted download.
    expect(route).toMatch(/if \(receipt\) \{\s+const pass = extendShareViewPass/);
    // HEAD never counts, as before.
    // A preview-only look (S3-4) is never counted: the counting branch skips it.
    expect(route).toContain("if (!head && response.ok && !previewOnly) {");
  });
});

describe("Shard 3 polish", () => {
  it("names the real limit of a shared folder's file list", () => {
    // The page said "200" while it lists a thousand.
    for (const copy of [sharePageCopy.zh, sharePageCopy.en]) {
      expect(copy["sharePage.maxIndexed"]).toContain("{max}");
      expect(copy["sharePage.maxIndexed"]).not.toContain("200");
    }
    expect(SHARE_DIRECTORY_LIST_LIMIT).toBe(1000);
    expect(source("src/app/share/[token]/page.tsx")).toContain('t("sharePage.maxIndexed", locale, { max: SHARE_DIRECTORY_LIST_LIMIT })');
  });
});
