/**
 * Media resumable upload — service unit tests.
 *
 * Mock database setup:
 *   - module-level `store` closure + resetStore()
 *   - vi.mock("@/lib/db", () => ({ prisma: makePrismaMock() }))
 *   - beforeEach reset store, afterEach clearAllMocks
 *
 * Tests cover: init / get / append / complete / cancel / sweep / error
 * codes. Real filesystem is used for chunk files via a tmp dir under
 * the upload staging directory.
 */
import * as fs from "node:fs/promises";
import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => vi.stubEnv("MEDIA_UPLOAD_TMP_DIR", `/tmp/vch-upload-service-${process.pid}`));

type SessionRow = {
  id: string;
  userId: string;
  filename: string;
  mimeType: string;
  totalSize: bigint;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: number[];
  storageNodeId: string | null;
  relativePath: string | null;
  status: string;
  resultImageId: string | null;
  checksum: string | null;
  errorMessage: string | null;
  expiresAt: Date;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

const store = {
  sessions: new Map<string, SessionRow>(),
  seq: 0,
};

function resetStore() {
  store.sessions.clear();
  store.seq = 0;
}

function makeRow(data: Partial<SessionRow> & { id: string; userId: string }): SessionRow {
  const base = new Date("2026-06-17T00:00:00Z").getTime();
  return {
    filename: "untitled.png",
    mimeType: "image/png",
    totalSize: BigInt(1024),
    chunkSize: 256,
    totalChunks: 4,
    receivedChunks: [],
    storageNodeId: null,
    relativePath: null,
    status: "PENDING",
    resultImageId: null,
    checksum: null,
    errorMessage: null,
    expiresAt: new Date(base + 86400 * 1000),
    completedAt: null,
    createdAt: new Date(base),
    updatedAt: new Date(base),
    ...data,
  };
}

function makePrismaMock() {
  const db = {
    $queryRaw: vi.fn(async () => []),
    setting: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    mediaUploadSession: {
      create: vi.fn(
        async ({ data }: { data: Omit<SessionRow, "id" | "createdAt" | "updatedAt" | "receivedChunks"> & { receivedChunks?: number[] } }) => {
          store.seq += 1;
          const row = makeRow({
            id: `sess_${store.seq}`,
            userId: data.userId,
            filename: data.filename,
            mimeType: data.mimeType,
            totalSize: data.totalSize,
            chunkSize: data.chunkSize,
            totalChunks: data.totalChunks,
            receivedChunks: data.receivedChunks ?? [],
            storageNodeId: data.storageNodeId,
            relativePath: data.relativePath,
            status: data.status,
            expiresAt: data.expiresAt,
          });
          store.sessions.set(row.id, row);
          return row;
        },
      ),
      findFirst: vi.fn(
        async ({ where }: { where: { id: string; userId: string } }) => {
          const row = store.sessions.get(where.id);
          if (!row) return null;
          if (row.userId !== where.userId) return null;
          return row;
        },
      ),
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) => {
          return store.sessions.get(where.id) ?? null;
        },
      ),
      findUniqueOrThrow: vi.fn(
        async ({ where }: { where: { id: string } }) => {
          const row = store.sessions.get(where.id);
          if (!row) throw new Error("not found");
          return row;
        },
      ),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Partial<SessionRow> }) => {
          const row = store.sessions.get(where.id);
          if (!row) throw new Error("not found");
          const next: SessionRow = {
            ...row,
            ...data,
            updatedAt: new Date("2026-06-17T01:00:00Z"),
          };
          store.sessions.set(where.id, next);
          return next;
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: {
            id: string | { in: string[] };
            userId?: string;
            receivedChunks?: { equals: number[] };
            status?: { in: string[] };
          };
          data: Partial<SessionRow>;
        }) => {
          let ids: string[];
          if (typeof where.id === "string") {
            ids = [where.id];
          } else {
            ids = where.id.in;
          }
          const userIdFilter = where.userId;
          const expectedChunks = where.receivedChunks?.equals;
          const statusIn = where.status?.in;
          let count = 0;
          for (const id of ids) {
            const row = store.sessions.get(id);
            if (!row) continue;
            if (userIdFilter !== undefined && row.userId !== userIdFilter) continue;
            if (statusIn && !statusIn.includes(row.status)) continue;
            if (expectedChunks) {
              const current = [...row.receivedChunks].sort((a, b) => a - b);
              const expected = [...expectedChunks].sort((a, b) => a - b);
              if (
                current.length !== expected.length ||
                current.some((v, i) => v !== expected[i])
              ) {
                continue;
              }
            }
            const next: SessionRow = {
              ...row,
              ...data,
              updatedAt: new Date("2026-06-17T01:00:00Z"),
            };
            store.sessions.set(id, next);
            count += 1;
          }
          return { count };
        },
      ),
      findMany: vi.fn(
        async ({
          where = {},
        }: {
          where?: { expiresAt?: { lt: Date }; status?: { in: string[] } };
        }) => {
          let rows = [...store.sessions.values()];
          if (where.expiresAt?.lt) {
            rows = rows.filter((r) => r.expiresAt.getTime() < where.expiresAt!.lt!.getTime());
          }
          if (where.status?.in) {
            rows = rows.filter((r) => where.status!.in!.includes(r.status));
          }
          return rows.map((r) => ({ id: r.id, status: r.status }));
        },
      ),
    },
  };
  return {
    ...db,
    $transaction: vi.fn(async (callback: (tx: typeof db) => Promise<unknown>) => callback(db)),
  };
}

vi.mock("@/lib/db", () => ({ prisma: makePrismaMock() }));
const freeBytes = vi.hoisted(() => ({ value: Number.MAX_SAFE_INTEGER as number | null }));
vi.mock("@/lib/storage/upload-limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage/upload-limits")>()),
  freeBytesOn: vi.fn(async () => freeBytes.value),
}));

import { uploadTmpDir } from "@/lib/runtime/work-dirs";

import { appendMediaUploadChunk, assembleMediaUploadChunks, getMediaUploadSession, readSessionTempDir, sweepExpiredMediaUploadSessions } from "../service";
import { assembleMediaUploadToFile, cleanupMediaUploadTempDir } from "@/lib/storage/upload-chunks";
import { cancelMediaUploadSession, completeMediaUploadSession, initMediaUploadSession } from "@/lib/storage/upload-session";
import { MAX_TOTAL_SIZE } from "../types";
import { DEFAULT_CHUNK_SIZE } from "@/lib/storage/upload-types";

const TEST_USER = "user_55c";

async function cleanTestDir() {
  try {
    await fs.rm(uploadTmpDir(), { recursive: true, force: true });
  } catch {
    // best-effort
  }
}

beforeEach(async () => {
  resetStore();
  await cleanTestDir();
});

afterEach(async () => {
  vi.clearAllMocks();
  await cleanTestDir();
});

describe("initMediaUploadSession", () => {
  it("creates a PENDING session with computed totalChunks", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "photo.jpg",
      mimeType: "image/jpeg",
      totalSize: 1024 * 1024 + 1, // 1MB + 1 byte
    });
    expect(view.status).toBe("PENDING");
    expect(view.totalChunks).toBe(Math.ceil((1024 * 1024 + 1) / DEFAULT_CHUNK_SIZE));
    expect(view.receivedChunks).toEqual([]);
    expect(view.missingChunks.length).toBe(view.totalChunks);
    expect(view.checksum).toBeNull();
  });

  it("refuses an upload the temp volume cannot hold", async () => {
    freeBytes.value = 600 * 1024 * 1024;
    try {
      await expect(
        initMediaUploadSession({ userId: TEST_USER, filename: "big.iso", mimeType: "application/octet-stream", totalSize: 100 * 1024 * 1024 }),
      ).rejects.toMatchObject({ reason: "insufficient_storage" });
      // Small uploads still fit under the same free space.
      await expect(
        initMediaUploadSession({ userId: TEST_USER, filename: "small.txt", mimeType: "text/plain", totalSize: 1024 }),
      ).resolves.toMatchObject({ status: "PENDING" });
    } finally {
      freeBytes.value = Number.MAX_SAFE_INTEGER;
    }
  });

  it("rejects oversized totalSize", async () => {
    await expect(
      initMediaUploadSession({
        userId: TEST_USER,
        filename: "huge.bin",
        mimeType: "image/png",
        totalSize: MAX_TOTAL_SIZE + 1,
      }),
    ).rejects.toThrow(/exceeds limit/);
  });

  it("honours custom chunkSize", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 1000,
      chunkSize: 100,
    });
    expect(view.chunkSize).toBe(100);
    expect(view.totalChunks).toBe(10);
  });
});

describe("getMediaUploadSession", () => {
  it("preserves a stored byte count beyond the safe integer limit in the session DTO", async () => {
    const row = makeRow({ id: "large", userId: TEST_USER, totalSize: BigInt("9007199254740993") });
    store.sessions.set(row.id, row);
    const view = await getMediaUploadSession(row.id, TEST_USER);
    expect(view?.totalSize).toBe("9007199254740993");
    expect(JSON.parse(JSON.stringify(view)).totalSize).toBe("9007199254740993");
  });

  it("returns null for unknown id", async () => {
    expect(await getMediaUploadSession("missing", TEST_USER)).toBeNull();
  });

  it("returns null when owned by a different user", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 100,
    });
    expect(await getMediaUploadSession(view.id, "other_user")).toBeNull();
  });
});

describe("appendMediaUploadChunk", () => {
  it("writes chunk file, transitions PENDING→UPLOADING, dedupes indices", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 1000,
      chunkSize: 100,
    });
    const id = view.id;
    expect(view.totalChunks).toBe(10);

    const after1 = await appendMediaUploadChunk({
      sessionId: id,
      userId: TEST_USER,
      index: 0,
      size: 100,
      buffer: Buffer.alloc(100, 0xaa),
    });
    expect(after1.status).toBe("UPLOADING");
    expect(after1.receivedChunks).toEqual([0]);
    expect(after1.missingChunks.length).toBe(9);

    // Re-upload same index: dedupes, no duplicate file write outside
    // the on-disk overwrite.
    const after1dup = await appendMediaUploadChunk({
      sessionId: id,
      userId: TEST_USER,
      index: 0,
      size: 100,
      buffer: Buffer.alloc(100, 0xbb),
    });
    expect(after1dup.receivedChunks).toEqual([0]);

    const after2 = await appendMediaUploadChunk({
      sessionId: id,
      userId: TEST_USER,
      index: 3,
      size: 100,
      buffer: Buffer.alloc(100, 0xcc),
    });
    expect(after2.receivedChunks).toEqual([0, 3]);

    // On disk we should have chunk-0 + chunk-3 (sorted alphabetically)
    const files = await readSessionTempDir(id);
    expect(files).toEqual([expect.stringMatching(/^chunk-0\.[a-f0-9-]{36}$/), expect.stringMatching(/^chunk-3\.[a-f0-9-]{36}$/)]);
  });

  it("rejects mismatched buffer.size vs declared size", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 1000,
      chunkSize: 100,
    });
    await expect(
      appendMediaUploadChunk({
        sessionId: view.id,
        userId: TEST_USER,
        index: 0,
        size: 100,
        buffer: Buffer.alloc(99, 0xaa),
      }),
    ).rejects.toThrow(/does not match/);
  });

  it("rejects declared size that does not match session plan for index", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 1000,
      chunkSize: 100,
    });
    // Mid chunks must be exactly chunkSize (100); last is also 100 here.
    await expect(
      appendMediaUploadChunk({
        sessionId: view.id,
        userId: TEST_USER,
        index: 0,
        size: 50,
        buffer: Buffer.alloc(50, 0xaa),
      }),
    ).rejects.toThrow(/expected 100 bytes/);
  });

  it("rejects out-of-range index", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 1000,
      chunkSize: 100,
    });
    await expect(
      appendMediaUploadChunk({
        sessionId: view.id,
        userId: TEST_USER,
        index: 100,
        size: 100,
        buffer: Buffer.alloc(100, 0xaa),
      }),
    ).rejects.toThrow(/exceeds/);
  });

  it("refuses append after COMPLETED", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 100,
      chunkSize: 100,
    });
    // Simulate full upload + complete
    await appendMediaUploadChunk({
      sessionId: view.id,
      userId: TEST_USER,
      index: 0,
      size: 100,
      buffer: Buffer.alloc(100, 0xaa),
    });
    const buf = await assembleMediaUploadChunks(view.id, TEST_USER);
    await completeMediaUploadSession({
      sessionId: view.id,
      userId: TEST_USER,
      buffer: buf,
    });
    await expect(
      appendMediaUploadChunk({
        sessionId: view.id,
        userId: TEST_USER,
        index: 0,
        size: 100,
        buffer: Buffer.alloc(100, 0xaa),
      }),
    ).rejects.toThrow(/already completed/);
  });
});

describe("assembleMediaUploadChunks", () => {
  it("rejects a truncated chunk on disk instead of completing a partial file", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER, filename: "a.png", mimeType: "image/png", totalSize: 10, chunkSize: 10,
    });
    await appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 0, size: 10, buffer: Buffer.alloc(10) });
    await fs.writeFile(`${uploadTmpDir()}/${view.id}/${(await readSessionTempDir(view.id)).find(file => file.startsWith("chunk-0."))!}`, Buffer.alloc(5));
    await expect(assembleMediaUploadChunks(view.id, TEST_USER)).rejects.toMatchObject({ reason: "chunk_size_unexpected" });
  });

  it("assembles only committed chunk bytes after a failed retry", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER, filename: "a.png", mimeType: "image/png", totalSize: 6, chunkSize: 3,
    });
    const write = (index: number, bytes: string) => appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index, size: 3, buffer: Buffer.from(bytes) });
    await write(0, "old");
    await write(1, "abc");
    const { prisma } = await import("@/lib/db");
    vi.mocked(prisma.mediaUploadSession.updateMany).mockRejectedValueOnce(new Error("database failed"));
    await expect(write(1, "new")).rejects.toThrow("database failed");
    expect(await assembleMediaUploadChunks(view.id, TEST_USER)).toEqual(Buffer.from("oldabc"));
    store.sessions.get(view.id)!.status = "FINALIZING";
    const assembled = await assembleMediaUploadToFile(view.id, TEST_USER);
    expect(await fs.readFile(assembled.path)).toEqual(Buffer.from("oldabc"));
  });

  it("reads a chunk only through the session's manifest: one it does not list is sent again and never assembled", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER, filename: "a.png", mimeType: "image/png", totalSize: 6, chunkSize: 3,
    });
    await appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 1, size: 3, buffer: Buffer.from("abc") });
    // A chunk stored under the one name a release before 2026-11-21 used, listed as received without a manifest entry.
    await fs.writeFile(`${uploadTmpDir()}/${view.id}/chunk-0`, "old");
    store.sessions.get(view.id)!.receivedChunks = [0, 1];
    await expect(assembleMediaUploadChunks(view.id, TEST_USER)).rejects.toMatchObject({ reason: "chunks_incomplete" });
    expect((await getMediaUploadSession(view.id, TEST_USER))?.receivedChunks).toEqual([1]);
  });

  it("rejects overwrites after a finalizer claims the session", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER, filename: "a.png", mimeType: "image/png", totalSize: 10, chunkSize: 10,
    });
    await appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 0, size: 10, buffer: Buffer.alloc(10, 1) });
    store.sessions.get(view.id)!.status = "FINALIZING";
    await expect(appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 0, size: 10, buffer: Buffer.alloc(10, 2) })).rejects.toMatchObject({ reason: "session_not_active" });
    expect(await fs.readFile(`${uploadTmpDir()}/${view.id}/${(await readSessionTempDir(view.id)).find(file => file.startsWith("chunk-0."))!}`)).toEqual(Buffer.alloc(10, 1));
  });

  it("does not replace an existing chunk when finalization wins after the initial state read", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER, filename: "a.png", mimeType: "image/png", totalSize: 10, chunkSize: 10,
    });
    await appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 0, size: 10, buffer: Buffer.alloc(10, 1) });
    const { prisma } = await import("@/lib/db");
    const find = vi.mocked(prisma.mediaUploadSession.findFirst);
    const original = find.getMockImplementation()!;
    find.mockImplementationOnce((async (...args) => {
      const snapshot = await original(...args);
      store.sessions.set(view.id, { ...store.sessions.get(view.id)!, status: "FINALIZING" });
      return snapshot;
    }) as typeof original);

    const retry = appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 0, size: 10, buffer: Buffer.alloc(10, 2) });
    await expect(retry).rejects.toMatchObject({ reason: "session_not_active" });
    expect(await fs.readFile(`${uploadTmpDir()}/${view.id}/${(await readSessionTempDir(view.id)).find(file => file.startsWith("chunk-0."))!}`)).toEqual(Buffer.alloc(10, 1));
  });

  it("does not resurrect cancellation that races the chunk status update", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER, filename: "a.png", mimeType: "image/png", totalSize: 10, chunkSize: 10,
    });
    const { prisma } = await import("@/lib/db");
    const update = vi.mocked(prisma.mediaUploadSession.updateMany);
    const original = update.getMockImplementation()!;
    update.mockImplementationOnce((...args) => {
      store.sessions.set(view.id, { ...store.sessions.get(view.id)!, status: "CANCELLED" });
      return original(...args);
    });
    await expect(appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 0, size: 10, buffer: Buffer.alloc(10) })).rejects.toMatchObject({ reason: "session_cancelled" });
    expect(store.sessions.get(view.id)!.status).toBe("CANCELLED");
  });

  it("concatenates chunks in order, throws on missing", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 30,
      chunkSize: 10,
    });
    // Upload chunks in non-sequential order to verify ordering
    for (const idx of [2, 0, 1]) {
      await appendMediaUploadChunk({
        sessionId: view.id,
        userId: TEST_USER,
        index: idx,
        size: 10,
        buffer: Buffer.from(`chunk-${idx}`.padStart(10, "_")),
      });
    }
    const buf = await assembleMediaUploadChunks(view.id, TEST_USER);
    expect(buf.toString()).toBe("___chunk-0___chunk-1___chunk-2");
  });

  it("throws chunks_incomplete when missing", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 30,
      chunkSize: 10,
    });
    await appendMediaUploadChunk({
      sessionId: view.id,
      userId: TEST_USER,
      index: 0,
      size: 10,
      buffer: Buffer.alloc(10, 0xaa),
    });
    await expect(
      assembleMediaUploadChunks(view.id, TEST_USER),
    ).rejects.toThrow(/Missing 2 chunk/);
  });
});

describe("completeMediaUploadSession", () => {
  it("flips status to COMPLETED, records sha256, removes temp dir", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 20,
      chunkSize: 10,
    });
    for (let i = 0; i < 2; i++) {
      await appendMediaUploadChunk({
        sessionId: view.id,
        userId: TEST_USER,
        index: i,
        size: 10,
        buffer: Buffer.from(`part-${i}`.padStart(10, "_")),
      });
    }
    const buf = await assembleMediaUploadChunks(view.id, TEST_USER);
    const after = await completeMediaUploadSession({
      sessionId: view.id,
      userId: TEST_USER,
      buffer: buf,
    });
    expect(after.status).toBe("COMPLETED");
    expect(after.checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(after.completedAt).toBeTruthy();
    expect(await readSessionTempDir(view.id)).toEqual([]);
  });

  it("refuses complete when caller is not owner", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 10,
      chunkSize: 10,
    });
    await appendMediaUploadChunk({
      sessionId: view.id,
      userId: TEST_USER,
      index: 0,
      size: 10,
      buffer: Buffer.alloc(10, 0xaa),
    });
    const buf = await assembleMediaUploadChunks(view.id, TEST_USER);
    await expect(
      completeMediaUploadSession({
        sessionId: view.id,
        userId: "stranger",
        buffer: buf,
      }),
    ).rejects.toThrow(/not found or does not belong/);
  });

  it("refuses complete when session is already CANCELLED", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 10,
      chunkSize: 10,
    });
    await appendMediaUploadChunk({
      sessionId: view.id,
      userId: TEST_USER,
      index: 0,
      size: 10,
      buffer: Buffer.alloc(10, 0xaa),
    });
    const buf = await assembleMediaUploadChunks(view.id, TEST_USER);
    await cancelMediaUploadSession(view.id, TEST_USER);
    await expect(
      completeMediaUploadSession({
        sessionId: view.id,
        userId: TEST_USER,
        buffer: buf,
      }),
    ).rejects.toThrow(/only PENDING\/UPLOADING/);
  });
});

describe("cancelMediaUploadSession", () => {
  it("flips to CANCELLED, removes temp dir", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 30,
      chunkSize: 10,
    });
    await appendMediaUploadChunk({
      sessionId: view.id,
      userId: TEST_USER,
      index: 0,
      size: 10,
      buffer: Buffer.alloc(10, 0xaa),
    });
    const after = await cancelMediaUploadSession(view.id, TEST_USER);
    expect(after.status).toBe("CANCELLED");
    expect(await readSessionTempDir(view.id)).toEqual([]);
  });

  it("refuses cancel when session is already COMPLETED", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 10,
      chunkSize: 10,
    });
    await appendMediaUploadChunk({
      sessionId: view.id,
      userId: TEST_USER,
      index: 0,
      size: 10,
      buffer: Buffer.alloc(10, 0xaa),
    });
    const buf = await assembleMediaUploadChunks(view.id, TEST_USER);
    await completeMediaUploadSession({
      sessionId: view.id,
      userId: TEST_USER,
      buffer: buf,
    });
    await expect(cancelMediaUploadSession(view.id, TEST_USER)).rejects.toThrow(
      /only PENDING\/UPLOADING/,
    );
  });
});

describe("sweepExpiredMediaUploadSessions", () => {
  it("does not remove chunks or overwrite a session claimed after the expired scan", async () => {
    const view = await initMediaUploadSession({ userId: TEST_USER, filename: "a.png", mimeType: "image/png", totalSize: 10, chunkSize: 10 });
    await appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 0, size: 10, buffer: Buffer.alloc(10) });
    const { prisma } = await import("@/lib/db");
    vi.mocked(prisma.mediaUploadSession.findMany).mockImplementationOnce(() => {
      store.sessions.get(view.id)!.status = "FINALIZING";
      return Promise.resolve([{ id: view.id, status: "UPLOADING" }]) as never;
    });
    expect(await sweepExpiredMediaUploadSessions()).toBe(0);
    expect(store.sessions.get(view.id)!.status).toBe("FINALIZING");
    expect(await readSessionTempDir(view.id)).toEqual([expect.stringMatching(/^chunk-0\.[a-f0-9-]{36}$/)]);
  });

  it("cancels PENDING/UPLOADING sessions past expiresAt", async () => {
    const view = await initMediaUploadSession({
      userId: TEST_USER,
      filename: "a.png",
      mimeType: "image/png",
      totalSize: 30,
      chunkSize: 10,
      ttlMs: 1, // expires immediately
    });
    // Wait long enough for the session to expire
    await new Promise((r) => setTimeout(r, 50));
    const swept = await sweepExpiredMediaUploadSessions();
    expect(swept).toBe(1);
    // After sweep, status should be CANCELLED
    const after = await getMediaUploadSession(view.id, TEST_USER);
    expect(after?.status).toBe("CANCELLED");
  });
});

describe("cleanupMediaUploadTempDir", () => {
  it("is idempotent on missing dir", async () => {
    await expect(cleanupMediaUploadTempDir("does-not-exist")).resolves.toBeUndefined();
  });
});


describe("streamed upload assembly", () => {
  it("assembles and hashes real chunk files without allocating a whole-file Buffer", async () => {
    const content = Buffer.alloc(196_609, 0x5a);
    const view = await initMediaUploadSession({ userId: TEST_USER, filename: "a.png", mimeType: "image/png", totalSize: content.length, chunkSize: 98_304 });
    for (let index = 0; index < view.totalChunks; index++) {
      const buffer = content.subarray(index * view.chunkSize, (index + 1) * view.chunkSize);
      await appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index, size: buffer.length, buffer });
    }
    store.sessions.get(view.id)!.status = "FINALIZING";
    const assembled = await assembleMediaUploadToFile(view.id, TEST_USER);
    expect(assembled.size).toBe(content.length);
    expect(assembled.checksum).toBe(createHash("sha256").update(content).digest("hex"));
    expect(await fs.readFile(assembled.path)).toEqual(content);
    // Windows reports synthetic mode bits; NTFS permissions use ACLs rather
    // than POSIX owner/group/other bits. Keep the privacy assertion on POSIX.
    if (process.platform !== "win32") {
      expect((await fs.stat(assembled.path)).mode & 0o777).toBe(0o600);
    }
    const completed = await completeMediaUploadSession({ sessionId: view.id, userId: TEST_USER, checksum: assembled.checksum, allowedStatuses: ["FINALIZING"] });
    expect(completed.checksum).toBe(assembled.checksum);
    expect(await readSessionTempDir(view.id)).toEqual([]);
  });
  it("keeps the disk reserve while chunks arrive and when the file is put together", async () => {
    // Admission looks at one upload against the free space of that moment. Several admitted together (or a
    // disk that filled meanwhile) wrote on until the volume the database shares was full.
    const view = await initMediaUploadSession({ userId: TEST_USER, filename: "a.bin", mimeType: "application/octet-stream", totalSize: 20, chunkSize: 10 });
    await appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 0, size: 10, buffer: Buffer.alloc(10) });
    freeBytes.value = 512 * 1024 * 1024 + 5;
    try {
      await expect(appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 1, size: 10, buffer: Buffer.alloc(10) })).rejects.toMatchObject({ reason: "insufficient_storage" });
      // Nothing of the refused chunk was written, and the session can go on once there is room.
      expect(await readSessionTempDir(view.id)).toEqual([expect.stringMatching(/^chunk-0\.[a-f0-9-]{36}$/)]);
      freeBytes.value = Number.MAX_SAFE_INTEGER;
      await appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 1, size: 10, buffer: Buffer.alloc(10) });
      store.sessions.get(view.id)!.status = "FINALIZING";
      freeBytes.value = 512 * 1024 * 1024 + 19;
      await expect(assembleMediaUploadToFile(view.id, TEST_USER)).rejects.toMatchObject({ reason: "insufficient_storage" });
      expect(await readSessionTempDir(view.id)).toEqual([expect.stringMatching(/^chunk-0\.[a-f0-9-]{36}$/), expect.stringMatching(/^chunk-1\.[a-f0-9-]{36}$/)]);
      freeBytes.value = 512 * 1024 * 1024 + 20;
      await expect(assembleMediaUploadToFile(view.id, TEST_USER)).resolves.toMatchObject({ size: 20 });
    } finally {
      freeBytes.value = Number.MAX_SAFE_INTEGER;
    }
  });
  it("requires finalization ownership before touching chunk files", async () => {
    const view = await initMediaUploadSession({ userId: TEST_USER, filename: "a.png", mimeType: "image/png", totalSize: 10, chunkSize: 10 });
    await expect(assembleMediaUploadToFile(view.id, TEST_USER)).rejects.toMatchObject({ reason: "session_not_active" });
    expect(await readSessionTempDir(view.id)).toEqual([]);
  });
  it("rejects a corrupt chunk and removes its incomplete assembled file", async () => {
    const view = await initMediaUploadSession({ userId: TEST_USER, filename: "a.png", mimeType: "image/png", totalSize: 10, chunkSize: 10 });
    await appendMediaUploadChunk({ sessionId: view.id, userId: TEST_USER, index: 0, size: 10, buffer: Buffer.alloc(10) });
    store.sessions.get(view.id)!.status = "FINALIZING";
    await fs.writeFile(`${uploadTmpDir()}/${view.id}/${(await readSessionTempDir(view.id)).find(file => file.startsWith("chunk-0."))!}`, Buffer.alloc(11));
    await expect(assembleMediaUploadToFile(view.id, TEST_USER)).rejects.toMatchObject({ reason: "chunk_size_unexpected" });
    expect(await readSessionTempDir(view.id)).toEqual([expect.stringMatching(/^chunk-0\.[a-f0-9-]{36}$/)]);
  });
});
