import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ connect: vi.fn(), query: vi.fn(), release: vi.fn(), end: vi.fn(), poolOn: vi.fn(), clientOn: vi.fn(), clientOff: vi.fn() }));
vi.mock("pg", () => ({
  Pool: vi.fn(function MockPool() { return { connect: mocks.connect, end: mocks.end, on: mocks.poolOn }; }),
}));
vi.mock("@/lib/config/env", () => ({ config: { db: { url: "postgresql://user:pass@127.0.0.1:5432/db?pool_max=10&connection_limit=10", poolSize: 10, poolIdleTimeoutMs: 30000 } } }));

import { closeLockPools } from "@/lib/db/lock-pools";
import { ConflictError } from "@/lib/errors";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";
import { AdvisoryLockBusyError, acquireAdvisoryLock, getLockKeys, hashToInt32, tryAcquireAdvisoryLock } from "../advisory-lock";

describe("advisory-lock service", () => {
  beforeEach(async () => {
    await closeLockPools();
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue({ query: mocks.query, release: mocks.release, on: mocks.clientOn, removeListener: mocks.clientOff });
    mocks.end.mockResolvedValue(undefined);
  });

  it("listens for connection errors on the pool and on a client while it holds a lock", async () => {
    // Without a listener an 'error' event is thrown: a PostgreSQL restart
    // (57P01 to every session) crashed the worker twice in production.
    mocks.query.mockResolvedValueOnce({ rows: [{ acquired: true }] }).mockResolvedValueOnce({ rows: [{ unlocked: true }] });
    const release = await tryAcquireAdvisoryLock("vps-backup-schedule", "global");
    expect(mocks.poolOn).toHaveBeenCalledWith("error", expect.any(Function));
    expect(mocks.clientOn).toHaveBeenCalledWith("error", expect.any(Function));
    const onError = mocks.clientOn.mock.calls[0]![1] as (error: Error) => void;
    expect(() => onError(new Error("terminating connection due to administrator command"))).not.toThrow();
    await release!();
    expect(mocks.clientOff).toHaveBeenCalledWith("error", onError);
  });

  it("closes the session instead of pooling it when the unlock fails", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ acquired: true }] }).mockRejectedValueOnce(new Error("connection lost"));
    const release = await tryAcquireAdvisoryLock("vps-backup-schedule", "global");
    await release!();
    expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({ message: "connection lost" }));
  });

  it("returns stable namespace and resource keys", () => {
    expect(getLockKeys("backup-restore", "abc").k1).toBe(45057);
    expect(getLockKeys("backup-restore", "resource-123")).toEqual(getLockKeys("backup-restore", "resource-123"));
    expect(getLockKeys("backup-restore", "a").k2).not.toBe(getLockKeys("backup-restore", "b").k2);
    expect(getLockKeys("unknown", "x").k1).toBe(hashToInt32("unknown"));
  });

  it("gives names that differ in two letters numbers of their own", () => {
    // Both pairs have one and the same number under the usual string hash (31 per letter).
    expect(hashToInt32("node:photos/Aa")).not.toBe(hashToInt32("node:photos/BB"));
    expect(hashToInt32("node:docs/C#")).not.toBe(hashToInt32("node:docs/BB"));
    const numbers = Array.from({ length: 5_000 }, (_, index) => hashToInt32(`node:photos/${index}.jpg`));
    expect(numbers.every((number) => Number.isInteger(number) && Math.abs(number) <= 2 ** 31)).toBe(true);
    expect(new Set(numbers).size).toBe(5_000);
  });

  it("acquires and releases on the exact same dedicated client", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [] }) // SET lock_timeout
      .mockResolvedValueOnce({ rows: [] }) // pg_advisory_lock
      .mockResolvedValueOnce({ rows: [{ unlocked: true }] });
    const release = await acquireAdvisoryLock("backup-restore", "backup-1");
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.query).toHaveBeenNthCalledWith(1, "SET lock_timeout = 30000");
    expect(mocks.query).toHaveBeenNthCalledWith(2, "SELECT pg_advisory_lock($1, $2)", [45057, hashToInt32("backup-1")]);
    expect(mocks.release).not.toHaveBeenCalled();
    await release();
    expect(mocks.query).toHaveBeenNthCalledWith(3, "SELECT pg_advisory_unlock($1, $2) AS unlocked", [45057, hashToInt32("backup-1")]);
    expect(mocks.release).toHaveBeenCalledTimes(1);
    await release();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it("protects a publish against concurrent ancestor deletion without excluding sibling writes", async () => {
    const { lockStorageFileOverwrite } = await import("@/lib/storage/file-overwrite-lock");
    mocks.query.mockResolvedValue({ rows: [{ unlocked: true }] });
    const unlock = await lockStorageFileOverwrite("node", "album/sub/image");
    const namespace = 45073;
    for (const ancestor of ["album", "album/sub"]) {
      expect(mocks.query).toHaveBeenCalledWith("SELECT pg_advisory_lock_shared($1, $2)", [namespace, hashToInt32(`node:${ancestor}`)]);
    }
    expect(mocks.query).toHaveBeenCalledWith("SELECT pg_advisory_lock($1, $2)", [namespace, hashToInt32("node:album/sub/image")]);
    await unlock();
    expect(mocks.query).toHaveBeenCalledWith("SELECT pg_advisory_unlock_shared($1, $2) AS unlocked", [namespace, hashToInt32("node:album")]);
  });

  it("releases the client immediately when a non-blocking lock is busy", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ acquired: false }] });
    await expect(tryAcquireAdvisoryLock("vps-backup-schedule", "global")).resolves.toBeNull();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it("keeps a successful try-lock client until explicit release", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ acquired: true }] }).mockResolvedValueOnce({ rows: [{ unlocked: true }] });
    const release = await tryAcquireAdvisoryLock("vps-backup-schedule", "global");
    expect(release).not.toBeNull();
    expect(mocks.release).not.toHaveBeenCalled();
    await release!();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it("discards the client if the result of a blocking or non-blocking lock is unknown", async () => {
    for (const acquire of [acquireAdvisoryLock, tryAcquireAdvisoryLock]) {
      if (acquire === acquireAdvisoryLock) mocks.query.mockResolvedValueOnce({ rows: [] }); // SET lock_timeout
      const failure = new Error("Query read timeout");
      mocks.query.mockRejectedValueOnce(failure);
      await expect(acquire("backup-restore", "backup-1")).rejects.toBe(failure);
      expect(mocks.release).toHaveBeenLastCalledWith(true);
    }
    expect(mocks.release).toHaveBeenCalledTimes(2);
  });

  describe("a lock that cannot be taken in time", () => {
    // Both were raw database errors: the request answered 500 "operation
    // failed" although nothing had failed, the resource was merely in use.
    const lockTimeout = () => Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });

    it("says the resource is busy when its holder outlasts the wait", async () => {
      mocks.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(lockTimeout());

      const failure = await acquireAdvisoryLock("docker-compose", "hub:local:site").catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(AdvisoryLockBusyError);
      expect(failure).toMatchObject({ status: 409, code: "CONFLICT", namespace: "docker-compose", message: "该资源上的另一项操作仍在进行，请稍后重试" });
      // Callers take a ConflictError for "this row already exists"; a busy lock is not that.
      expect(failure).not.toBeInstanceOf(ConflictError);
      // The connection goes back to the pool: the cancelled statement left it usable.
      expect(mocks.release).toHaveBeenCalledTimes(1);
      expect(mocks.release).toHaveBeenCalledWith(undefined);
    });

    it("says so in the caller's language", async () => {
      mocks.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(lockTimeout());
      await expect(withApiCopyLocale("en", () => acquireAdvisoryLock("docker-compose", "hub:local:site"))).rejects.toThrow(
        "Another operation on this resource is still in progress. Try again shortly.",
      );
    });

    it("discards the session when a second lock times out after the first was granted", async () => {
      mocks.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(lockTimeout());
      await expect(acquireAdvisoryLock("storage-editable", "source", { additionalResourceId: "destination" }))
        .rejects.toBeInstanceOf(AdvisoryLockBusyError);
      expect(mocks.release).toHaveBeenCalledWith(true);
    });

    it("says the system is busy when every lock connection is in use", async () => {
      // pg-pool's own message after connectionTimeoutMillis without a free slot.
      mocks.connect.mockRejectedValue(new Error("timeout exceeded when trying to connect"));

      for (const acquire of [acquireAdvisoryLock, tryAcquireAdvisoryLock]) {
        const failure = await acquire("storage-editable", "node-1:notes.md").catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdvisoryLockBusyError);
        expect(failure).toMatchObject({ status: 409, message: "当前并发操作过多，请稍后重试" });
      }
    });

    it("waits as long as the caller asks", async () => {
      mocks.query.mockResolvedValue({ rows: [{ unlocked: true }] });
      const release = await acquireAdvisoryLock("backup-restore", "backup-1", { timeoutMs: 250.9 });
      expect(mocks.query).toHaveBeenNthCalledWith(1, "SET lock_timeout = 250");
      await release();
    });

    it("leaves any other database failure as it is", async () => {
      mocks.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(Object.assign(new Error("terminating connection"), { code: "57P01" }));
      const failure = await acquireAdvisoryLock("backup-restore", "backup-1").catch((error: unknown) => error);
      expect(failure).not.toBeInstanceOf(AdvisoryLockBusyError);
      expect((failure as Error).message).toBe("terminating connection");
    });
  });
});

describe("advisory-lock namespaces", () => {
  it("maps extended dangerous-op namespaces to stable keys", () => {
    expect(getLockKeys("docker-compose", "hub:local:site").k1).toBe(45062);
    expect(getLockKeys("server-delete", "srv_1").k1).toBe(45063);
    expect(getLockKeys("playbook-execute", "pb_1").k1).toBe(45061);
    expect(getLockKeys("playbook-lifecycle", "pb_1").k1).toBe(45065);
    expect(getLockKeys("ticket-sla-enqueue", "global").k1).toBe(45068);
    expect(getLockKeys("quick-service-enqueue", "minio:hub-host").k1).toBe(45069);
  });
});
