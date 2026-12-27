import { Client } from "pg";
import { describe, expect, it, vi } from "vitest";

import { closeLockPools } from "@/lib/db/lock-pools";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { AdvisoryLockBusyError, acquireMonitoredAdvisoryLock, acquireAdvisoryLock, getLockKeys, tryAcquireAdvisoryLock } from "../advisory-lock";

const hasDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "1" &&
  Boolean(process.env.DATABASE_URL);

describe("advisory-lock keys", () => {
  it("maps the same namespace and resource to stable lock keys", () => {
    expect(getLockKeys("backup-restore", "resource-1")).toEqual(
      getLockKeys("backup-restore", "resource-1"),
    );
    expect(getLockKeys("backup-restore", "resource-1")).not.toEqual(
      getLockKeys("backup-restore", "resource-2"),
    );
  });
});

if (hasDatabase) {
  describe("advisory-lock PostgreSQL integration", () => {
    it("holds the lock on one session until release and exposes it afterwards", async () => {
      const resource = `integration-${Date.now()}-${Math.random()}`;
      const releaseFirst = await acquireAdvisoryLock("backup-restore", resource);
      const whileHeld = await tryAcquireAdvisoryLock("backup-restore", resource);
      expect(whileHeld).toBeNull();
      await releaseFirst();
      const afterRelease = await tryAcquireAdvisoryLock("backup-restore", resource);
      expect(afterRelease).not.toBeNull();
      await afterRelease!();
    });

    it("reports a held lock as busy once the wait is over, and keeps its connection usable", async () => {
      const resource = `busy-${Date.now()}-${Math.random()}`;
      const held = await acquireAdvisoryLock("backup-restore", resource);
      try {
        const started = Date.now();
        await expect(acquireAdvisoryLock("backup-restore", resource, { timeoutMs: 300 })).rejects.toBeInstanceOf(AdvisoryLockBusyError);
        expect(Date.now() - started).toBeGreaterThanOrEqual(250);
        // The waiter's connection went back to the pool and takes other locks.
        const other = await acquireAdvisoryLock("backup-restore", `${resource}-other`);
        await other();
      } finally {
        await held();
      }
      // Released: the same lock is free again, with the default wait.
      const again = await acquireAdvisoryLock("backup-restore", resource);
      await again();
    });

    it("never lends out a session whose timed-out query can still acquire a lock", async () => {
      const url = assertDisposableTestDatabase();
      const holder = new Client({ connectionString: url.href });
      const resource = "client-read-timeout";
      const { k1, k2 } = getLockKeys("backup-restore", resource);
      await closeLockPools();
      await holder.connect();
      try {
        await holder.query("SELECT pg_advisory_lock($1,$2)", [k1, k2]);
        // The client stops waiting before PostgreSQL's lock_timeout. The backend can still take the lock.
        url.searchParams.set("query_timeout", "1000");
        vi.stubEnv("DATABASE_URL", url.href);
        await expect(acquireAdvisoryLock("backup-restore", resource)).rejects.toThrow("Query read timeout");
        await holder.query("SELECT pg_advisory_unlock($1,$2)", [k1, k2]);
        await expect.poll(async () => {
          const { rows } = await holder.query("SELECT pg_try_advisory_lock($1,$2) AS acquired", [k1, k2]);
          return rows[0].acquired;
        }).toBe(true);
      } finally {
        vi.unstubAllEnvs();
        await holder.end();
        await closeLockPools();
      }
    });

    it("survives PostgreSQL ending its sessions, idle or holding a lock (restart, 57P01)", async () => {
      // A PostgreSQL restart terminates every session. An 'error' event on
      // a pooled connection with no listener is thrown: that crashed the
      // worker process twice in production.
      const admin = new Client({ connectionString: process.env.DATABASE_URL });
      await admin.connect();
      const holderPid = async (resource: string) => {
        const { k1, k2 } = getLockKeys("backup-restore", resource);
        const { rows } = await admin.query<{ pid: number }>(
          "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = $1::bigint::oid AND objid = $2::bigint::oid AND objsubid = 2",
          [k1 >>> 0, k2 >>> 0],
        );
        return rows[0]!.pid;
      };
      const terminate = async (pids: number[]) => {
        await admin.query("SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid", [pids]);
        for (let i = 0; i < 50; i++) {
          const { rows } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE pid = ANY($1::int[])", [pids]);
          if (rows.length === 0) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      };
      const uncaught: unknown[] = [];
      const onUncaught = (error: unknown) => { uncaught.push(error); };
      process.on("uncaughtException", onUncaught);
      try {
        const resource = `terminate-${Date.now()}-${Math.random()}`;
        // Two connections: one goes back to the pool idle, one holds a lock.
        const first = await acquireAdvisoryLock("backup-restore", `${resource}-idle`);
        const held = await acquireMonitoredAdvisoryLock("backup-restore", resource);
        await held.assertHeld();
        const idlePid = await holderPid(`${resource}-idle`);
        const heldPid = await holderPid(resource);
        expect(heldPid).not.toBe(idlePid);
        await first();
        await terminate([idlePid, heldPid]);
        expect(held.signal.aborted).toBe(true);
        await expect(held.assertHeld()).rejects.toThrow();
        await held.release();
        // The lock ended with its session, and the pool takes new ones.
        const again = await acquireMonitoredAdvisoryLock("backup-restore", resource);
        try {
          expect(BigInt(again.generation)).toBeGreaterThan(BigInt(held.generation));
          await again.assertHeld();
          await expect(held.assertHeld()).rejects.toThrow();
        } finally {
          await again.release();
        }
      } finally {
        process.off("uncaughtException", onUncaught);
        await admin.end();
      }
      expect(uncaught).toEqual([]);
    });
  });
}
