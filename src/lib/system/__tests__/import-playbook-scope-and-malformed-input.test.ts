import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { scopedPlaybooks } from "@/lib/system/import-executors-automation";
import { importPlaybooksSchema } from "@/lib/system/config-schema";
import { executeImport } from "@/lib/system/import-executors";

describe("import playbook scope and malformed input", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.jobEvent.create.mockResolvedValue({ id: "evt-1" });
    prismaMock.jobEvent.createMany.mockResolvedValue({ count: 0 });
    lockForTransactionMock.mockResolvedValue(undefined);
    tryAcquireAdvisoryLockMock.mockResolvedValue(async () => undefined);
  });

  describe("C-01: scopedPlaybooks strict null-team server boundary", () => {
    it("rejects a null-team playbook targeting customer-owned servers while allowing matching scopes", () => {
      const servers = new Map<string, { teamId: string | null }>([
        ["srv-cust-a", { teamId: "team-a" }],
        ["srv-null", { teamId: null }],
      ]);
      const users = new Map<string, { teamId: string | null; isAdmin: boolean }>([
        ["admin-1", { teamId: null, isAdmin: true }],
        ["user-a", { teamId: "team-a", isAdmin: false }],
      ]);
      const makePlaybook = (id: string, teamId: string | null, serverIds: string[]) => ({
        id,
        name: id,
        description: null,
        triggerType: "cron" as const,
        triggerConfig: { type: "cron" as const, expression: "0 * * * *" },
        steps: [{ id: "s1", name: "Run uptime", type: "run_command" as const, retry: 0, timeoutSec: 30, config: { command: "uptime", serverIds } }],
        chainRetry: 0,
        enabled: true,
        createdById: "admin-1",
        createdAt: "2026-01-01T00:00:00.000Z",
        teamId,
      });

      const kept = scopedPlaybooks(
        importPlaybooksSchema.parse([
          makePlaybook("pb-null-to-customer", null, ["srv-cust-a"]),
          makePlaybook("pb-null-to-null", null, ["srv-null"]),
          makePlaybook("pb-team-a-to-team-a", "team-a", ["srv-cust-a"]),
          makePlaybook("pb-team-a-to-null", "team-a", ["srv-null"]),
        ]),
        servers,
        users,
      );

      expect(kept.map((p) => p.id)).toEqual(["pb-null-to-null", "pb-team-a-to-team-a"]);
    });
  });

  describe("C-06: executeImport handles malformed input safely without throwing TypeError", () => {
    it("returns a rolled-back structured error when file.tables is missing", async () => {
      const res = await executeImport(
        { version: 999 } as unknown as Parameters<typeof executeImport>[0],
        { dryRun: false, overwriteExisting: false, importUsers: false, importSettings: false },
      );
      expect(res.rolledBack).toBe(true);
      expect(res.skipped).toBe(0);
      expect(res.errors).toEqual(["IMPORT_FAILED.validation"]);
    });
  });
});
