import { beforeEach, expect, it, vi } from "vitest";
import { issueInstallReveal } from "@/lib/quick-service/install-reveal";
import { exportSettings } from "@/lib/system/export-collectors";

const { db, ownerSession } = vi.hoisted(() => ({
  db: {
    setting: { findMany: vi.fn(), create: vi.fn() }, approvalPolicyOverride: { findMany: vi.fn() },
    $queryRaw: vi.fn(), $transaction: vi.fn(), server: { findMany: vi.fn() }, executionLog: { createMany: vi.fn() },
    commandRequest: { findFirst: vi.fn(), create: vi.fn() }, commandTarget: { findMany: vi.fn() },
    scheduledTask: { findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), findUniqueOrThrow: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    scheduledTaskRun: { create: vi.fn(), createMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  }, ownerSession: vi.fn(), executeAuth: vi.fn(), enqueue: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/api-token/authorization", () => ({ loadJobOwnerSession: ownerSession }));
beforeEach(() => { vi.resetAllMocks(); db.setting.findMany.mockResolvedValue([]); });

it.each(["standard", "full"] as const)("%s exports omit even an unconsumed install credential", async mode => {
  await issueInstallReveal({ userId: "operator", teamId: null, serverId: null, slug: "alist" }, "container", {
    accessUrl: null, credentials: [{ label: "admin", value: "test-credential" }], notes: [],
  });
  const row = db.setting.create.mock.lastCall![0].data;
  expect(row.key).toMatch(/^quick-service\.reveal\.[0-9a-f]{64}$/);
  const ordinary = { key: "platform.name", value: "hub" };
  db.setting.findMany.mockResolvedValue([row, ordinary]);
  expect(await exportSettings(mode, "global")).toEqual([ordinary]);
  expect(db.setting.findMany.mock.lastCall![0].where.NOT).toContainEqual({ key: { startsWith: "quick-service.reveal." } });
});
