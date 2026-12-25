import { beforeEach, describe, expect, it, vi } from "vitest";
import { JobStatus } from "@prisma/client";

const { prismaMock, lockForTransactionMock, tryAcquireAdvisoryLockMock } = vi.hoisted(() => ({
  prismaMock: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    job: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      updateManyAndReturn: vi.fn(),
    },
    jobEvent: {
      create: vi.fn(),
      createMany: vi.fn(),
    },
    setting: {
      findMany: vi.fn(),
      upsert: vi.fn(),
    },
    backupSchedule: {
      findMany: vi.fn(),
    },
  },
  lockForTransactionMock: vi.fn(),
  tryAcquireAdvisoryLockMock: vi.fn(),
  escalateBreachedTicketsMock: vi.fn(),
  deliverQueuedEventMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
}));

vi.mock("@/lib/concurrency/advisory-lock", async () => {
  const actual = await vi.importActual<typeof import("@/lib/concurrency/advisory-lock")>("@/lib/concurrency/advisory-lock");
  return {
    ...actual,
    lockForTransaction: lockForTransactionMock,
    tryAcquireAdvisoryLock: tryAcquireAdvisoryLockMock,
  };
});
import { scrubQuickServiceJobPayloadSecrets } from "@/lib/job/terminal-payload";
import { cancelJob } from "@/lib/job/service-lifecycle";
import { recoverStaleRunningJobs } from "@/lib/job/service-maintenance";

describe("Round 15 Track C remediations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.jobEvent.create.mockResolvedValue({ id: "evt-1" });
    prismaMock.jobEvent.createMany.mockResolvedValue({ count: 0 });
    lockForTransactionMock.mockResolvedValue(undefined);
    tryAcquireAdvisoryLockMock.mockResolvedValue(async () => undefined);
  });

  describe("C-02: QuickService secret scrubbing on cancelJob and lease-expiry reap", () => {
    const secretPayload = {
      action: "install",
      slug: "memos",
      installNoticeCredentials: [{ label: "Admin", value: "super-secret" }],
      template: {
        initialPassword: "pw-123",
        envJson: { DB_PASSWORD: "db-secret", PUBLIC_PORT: "8080" },
      },
    };

    it("scrubs plaintext secrets atomically inside a transaction when a QuickService job is cancelled via cancelJob", async () => {
      prismaMock.$transaction.mockImplementation(async (cb: (tx: typeof prismaMock) => Promise<unknown>) => cb(prismaMock));
      prismaMock.job.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.job.findUnique.mockResolvedValue({
        type: "quick_service.lifecycle",
        status: JobStatus.CANCELLED,
        payload: secretPayload,
      });

      await cancelJob("job-qs-1", { userId: "u1", roles: ["admin"], currentTeamId: null });

      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.job.updateMany).toHaveBeenCalledTimes(2);
      const scrubCall = prismaMock.job.updateMany.mock.calls[1]![0];
      expect(scrubCall.where).toEqual({
        id: "job-qs-1",
        status: { in: [JobStatus.COMPLETED, JobStatus.FAILED, JobStatus.CANCELLED] },
      });
      const writtenPayload = scrubCall.data.payload as Record<string, unknown>;
      expect(writtenPayload).not.toHaveProperty("installNoticeCredentials");
      const tpl = writtenPayload.template as Record<string, unknown>;
      expect(tpl.initialPassword).toBe("[redacted]");
      expect((tpl.envJson as Record<string, unknown>).DB_PASSWORD).toBe("[redacted]");
      expect((tpl.envJson as Record<string, unknown>).PUBLIC_PORT).toBe("8080");
    });

    it("scrubs plaintext secrets inside the same transaction when recoverStaleRunningJobs marks an exhausted QuickService job FAILED", async () => {
      prismaMock.job.updateManyAndReturn.mockResolvedValueOnce([]);
      const txUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
      const txFindUnique = vi.fn().mockResolvedValue({
        type: "quick_service.lifecycle",
        status: JobStatus.FAILED,
        payload: secretPayload,
      });
      prismaMock.$transaction.mockImplementation(async (cb: (tx: typeof prismaMock) => Promise<unknown>) => {
        const tx = {
          ...prismaMock,
          job: {
            ...prismaMock.job,
            fields: { maxAttempts: "maxAttempts" },
            findUnique: txFindUnique,
            updateMany: txUpdateMany,
            updateManyAndReturn: vi.fn().mockResolvedValue([
              { id: "job-qs-expired", type: "quick_service.lifecycle", title: "Install", attempts: 1, maxAttempts: 1, payload: secretPayload },
            ]),
          },
        };
        return cb(tx as unknown as typeof prismaMock);
      });
      (prismaMock.job as Record<string, unknown>).fields = { maxAttempts: "maxAttempts" };

      const result = await recoverStaleRunningJobs({ staleBefore: new Date() });
      expect(result.failed).toEqual(["job-qs-expired"]);
      expect(txFindUnique).toHaveBeenCalledTimes(1);
      expect(txUpdateMany).toHaveBeenCalledTimes(1);
      const writtenPayload = txUpdateMany.mock.calls[0]![0].data.payload as Record<string, unknown>;
      expect(writtenPayload).not.toHaveProperty("installNoticeCredentials");
    });

    it("does not scrub while a QuickService job is RUNNING or PENDING (preserving retry credentials)", async () => {
      for (const status of [JobStatus.RUNNING, JobStatus.PENDING]) {
        prismaMock.job.findUnique.mockResolvedValueOnce({
          type: "quick_service.lifecycle",
          status,
          payload: secretPayload,
        });
        const changed = await scrubQuickServiceJobPayloadSecrets("job-non-terminal");
        expect(changed).toBe(false);
      }
      expect(prismaMock.job.updateMany).not.toHaveBeenCalled();
    });
  });
});
