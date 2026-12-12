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
import { AdvisoryLockBusyError } from "@/lib/concurrency/advisory-lock";
import { lockStorageOperation, STORAGE_OPERATION_JOB_WAIT_MS, STORAGE_OPERATION_WAIT_MS, storageOperationLockIds } from "@/lib/storage/operation-lock";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

beforeEach(() => {
  vi.resetAllMocks();
});

describe("S3-P2-2: one long copy no longer blocks every other change on its node", () => {
  it("locks the path of the change exclusively and the folders above it shared", async () => {
    const release = vi.fn(async () => undefined);
    mocks.acquire.mockResolvedValue(release);

    expect(await lockStorageOperation("node", "Docs/Reports/Q1.txt", { sourcePath: "Inbox/Q1.txt", waitMs: 500 })).toBe(release);

    const [namespace, primary, options] = mocks.acquire.mock.calls[0]!;
    expect(namespace).toBe("storage-file-operation");
    // The path, not the node: the lock used to be taken on the node's id.
    expect(primary).toBe("node:docs/reports/q1.txt");
    expect(options.additionalResourceId).toBe("node:inbox/q1.txt");
    expect([...options.sharedResourceIds].sort()).toEqual(["node:", "node:docs", "node:docs/reports", "node:inbox"]);
    expect(options.timeoutMs).toBe(500);

    await lockStorageOperation("node", "docs/new-folder");
    expect(mocks.acquire.mock.calls[1]![2].timeoutMs).toBe(STORAGE_OPERATION_WAIT_MS);
    // A quick change waits a few seconds for its turn; a queued job longer. Neither fails at once any more.
    expect(STORAGE_OPERATION_WAIT_MS).toBeGreaterThanOrEqual(3_000);
    expect(STORAGE_OPERATION_JOB_WAIT_MS).toBeGreaterThan(STORAGE_OPERATION_WAIT_MS);
  });

  it("answers null when the paths are still held after the wait, and passes other failures on", async () => {
    mocks.acquire.mockRejectedValueOnce(new AdvisoryLockBusyError("storage-file-operation", "held", null));
    expect(await lockStorageOperation("node", "docs/a.txt")).toBeNull();
    mocks.acquire.mockRejectedValueOnce(new Error("connection refused"));
    await expect(lockStorageOperation("node", "docs/a.txt")).rejects.toThrow("connection refused");
  });

  it("makes two operations wait for each other only when their paths overlap", () => {
    // What PostgreSQL decides with these ids: an exclusive id meets the same id of the other operation.
    const ids = (target: string, from?: string) => {
      const locks = storageOperationLockIds("node", target, from);
      const exclusive = new Set([locks.resourceId, ...(locks.additionalResourceId ? [locks.additionalResourceId] : [])]);
      return { exclusive, all: new Set([...exclusive, ...locks.sharedResourceIds]) };
    };
    const conflict = (a: ReturnType<typeof ids>, b: ReturnType<typeof ids>) =>
      [...a.exclusive].some((id) => b.all.has(id)) || [...b.exclusive].some((id) => a.all.has(id));

    const longCopy = ids("backups/2026/archive", "media/films");
    // A rename, a new folder, a delete elsewhere on the node: these used to fail as "busy" for as long as the copy ran.
    expect(conflict(longCopy, ids("docs/report-final.txt", "docs/report.txt"))).toBe(false);
    expect(conflict(longCopy, ids("docs/new-folder"))).toBe(false);
    expect(conflict(longCopy, ids("media/music/old.mp3"))).toBe(false);
    expect(conflict(longCopy, ids("backups/2026/other"))).toBe(false);
    // What the copy reads or writes, anything inside it, and the folders leading to it stay as they are.
    expect(conflict(longCopy, ids("media/films/a.mkv"))).toBe(true);
    expect(conflict(longCopy, ids("media/films"))).toBe(true);
    expect(conflict(longCopy, ids("media-old", "media"))).toBe(true);
    expect(conflict(longCopy, ids("backups/2026/archive/part1"))).toBe(true);
    expect(conflict(longCopy, ids("backups/2026"))).toBe(true);
    // Windows paths differ only in case: the same lock.
    expect(conflict(ids("Docs/A.txt"), ids("docs/a.TXT"))).toBe(true);
    // An operation on the root still excludes every other one.
    expect(conflict(ids(""), ids("docs/a.txt"))).toBe(true);
  });

  it("leaves no file operation on the lock of the whole node", () => {
    for (const file of [
      "src/lib/files/copy-operation.ts",
      "src/lib/files/delete-operation.ts",
      "src/lib/files/create-folder.ts",
      "src/lib/files/rename-operation.ts",
      "src/lib/files/recycle-operations.ts",
      "src/lib/storage/mutation-lock.ts",
    ]) {
      const text = source(file);
      expect(text, file).not.toContain('tryAcquireAdvisoryLock("storage-file-operation"');
      expect(text, file).not.toContain('getLockKeys("storage-file-operation", nodeId)');
      expect(text, file).toMatch(/lockStorageOperation|storageOperationLockIds|lockStorageWriteAccess|lockStorageMove/);
    }
    // The single-connection path (rename, move, SFTP delete) takes the same subtree ids and waits for them.
    const mutationLock = source("src/lib/storage/mutation-lock.ts");
    expect(mutationLock).toContain("storageOperationLockIds(nodeId, destination, effectiveSource)");
    expect(mutationLock).toContain("pg_advisory_xact_lock_shared");
    expect(mutationLock).not.toContain("pg_try_advisory_xact_lock");
  });
});
