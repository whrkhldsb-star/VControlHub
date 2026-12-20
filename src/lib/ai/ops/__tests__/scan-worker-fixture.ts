import { afterEach, beforeEach, vi } from "vitest";

const {
  jobMocks,
  alertCountMock,
  commandFailureCountMock,
  playbookFailureCountMock,
  serverCountMock,
  backupFailureCountMock,
  aiOpsLogCountMock,
  aiOpsLogDeleteManyMock,
  pruneJobsMock,
  getSettingMock,
  providerFindFirstMock,
  sendChatRequestMock,
  latestSamplesMock,
  cleanupCandidates,
} = vi.hoisted(() => ({
  latestSamplesMock: vi.fn(async (_sql: TemplateStringsArray) => [] as unknown[]),
  cleanupCandidates: vi.fn(async () => [] as Array<{ id: string; excess: bigint }>),
  jobMocks: {
    enqueueJob: vi.fn(),
    claimNextJob: vi.fn(),
    heartbeatJob: vi.fn(),
    completeJob: vi.fn(),
    failJob: vi.fn(),
    findFirst: vi.fn(),
  },
  alertCountMock: vi.fn(),
  commandFailureCountMock: vi.fn(),
  playbookFailureCountMock: vi.fn(),
  serverCountMock: vi.fn(),
  backupFailureCountMock: vi.fn(),
  aiOpsLogCountMock: vi.fn(),
  aiOpsLogDeleteManyMock: vi.fn(),
  pruneJobsMock: vi.fn(),
  getSettingMock: vi.fn(),
  providerFindFirstMock: vi.fn(),
  sendChatRequestMock: vi.fn(),
}));

vi.mock("@/lib/job/service", () => ({
  enqueueJob: jobMocks.enqueueJob,
  claimNextJob: jobMocks.claimNextJob,
  heartbeatJob: jobMocks.heartbeatJob,
  completeJob: jobMocks.completeJob,
  failJob: jobMocks.failJob,
  pruneCompletedJobsByType: pruneJobsMock,
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  lockForTransaction: vi.fn(async () => undefined),
}));

vi.mock("@/lib/health/service-alerts", () => ({
  evaluateAlerts: vi.fn(async () => ({ evaluated: true })),
}));

const platformLocale = vi.hoisted(() => ({ value: "zh" as "zh" | "en" }));
vi.mock("@/lib/settings/platform-defaults", () => ({
  getPlatformDefaults: async () => ({ locale: platformLocale.value, theme: "dark" }),
}));

vi.mock("@/lib/settings/service", () => ({
  getSetting: getSettingMock,
}));

vi.mock("@/lib/ai/service-runtime", () => ({
  sendChatRequestToProvider: sendChatRequestMock,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    setting: { findUnique: vi.fn(async () => null), upsert: vi.fn(), findMany: vi.fn(async ({ where }) => Promise.all(where.key.in.map(async (key: string) => ({ key, value: await getSettingMock(key) })))) },
    $transaction: vi.fn(async (run) => run(prisma)),
    auditLog: { create: vi.fn() },
    $executeRaw: vi.fn(),
    job: {
      findFirst: jobMocks.findFirst,
      findMany: vi.fn(async () => []),
      findUniqueOrThrow: vi.fn(async () => ({ payload: {} })),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
      count: vi.fn(async () => 0),
    },
    systemConfig: {
      findUnique: vi.fn(async () => null),
    },
    aiProvider: {
      findMany: vi.fn(async () => []),
      findFirst: providerFindFirstMock,
    },
    knowledgeDocument: { findMany: vi.fn(async () => []) },
    alertRule: {
      count: alertCountMock,
    },
    commandRequest: {
      count: commandFailureCountMock,
    },
    playbookRun: {
      count: playbookFailureCountMock,
    },
    server: {
      count: serverCountMock,
    },
    metricSnapshot: {
      findMany: vi.fn(async () => []),
    },
    // Each server's latest sample (DISTINCT ON in SQL).
    $queryRaw: (sql: TemplateStringsArray) => {
      if (sql.join("").includes("AS excess FROM")) return cleanupCandidates();
      return sql.join("").includes("FROM jobs") ? [{ id: "job_1" }] : latestSamplesMock(sql);
    },
    backupRecord: {
      count: backupFailureCountMock,
    },
    aiOpsLog: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        const id = `log_${Date.now()}_${Math.random().toString(16).slice(2)}`;
        return Promise.resolve({
          id,
          triggerType: data.triggerType,
          mode: data.mode,
          status: data.status,
          findings: data.findings,
          actions: data.actions,
          notes: data.notes ?? null,
          errorMessage: null,
          providerId: data.providerId ?? null,
          startedAt: data.startedAt ?? new Date(),
          completedAt: null,
          durationMs: null,
          triggeredById: data.triggeredById ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }),
      findUnique: vi.fn(async () => ({
        startedAt: new Date(Date.now() - 1000),
      })),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => ({
          id: where.id,
          triggerType: "manual",
          mode: "recommendation",
          status: data.status,
          findings: data.findings,
          actions: data.actions,
          notes: data.notes ?? null,
          errorMessage: data.errorMessage ?? null,
          providerId: null,
          startedAt: new Date(Date.now() - 1000),
          completedAt: data.completedAt ?? new Date(),
          durationMs: 1000,
          triggeredById: null,
          createdAt: new Date(Date.now() - 1000),
          updatedAt: new Date(),
        }),
      ),
      updateMany: vi.fn(async () => ({ count: 1 })),
      count: aiOpsLogCountMock,
      deleteMany: aiOpsLogDeleteManyMock,
    },
  },
}));

import { stopAiOpsScanWorkerForTests } from "../scan-worker";
import { prisma } from "@/lib/db";
import { serializeAiOpsProviderBinding, AI_OPS_BINDING_KEY } from "../provider-binding";
const alertJobs = () => jobMocks.enqueueJob.mock.calls.filter(([input]) => input.type === "alert.evaluate");

const boundProvider = {
  id: "provider-1", name: "On call", createdBy: "admin-1", defaultModel: "ops-model",
  type: "OPENAI_COMPATIBLE", baseUrl: "https://provider.example/v1", apiKey: "encrypted-key",
} as const;

function configureProvider(mode: string, defaultModel = "ops-model") {
  const provider = { ...boundProvider, defaultModel };
  providerFindFirstMock.mockResolvedValue(provider);
  getSettingMock.mockImplementation(async (key: string) => {
    if (key === AI_OPS_BINDING_KEY) return serializeAiOpsProviderBinding(provider);
    if (key === "ai.ops.provider") return provider.id;
    return mode;
  });
}

beforeEach(() => {
  latestSamplesMock.mockReset().mockResolvedValue([]);
  jobMocks.findFirst.mockReset();
  jobMocks.findFirst.mockResolvedValue(null);
  jobMocks.enqueueJob.mockReset();
  jobMocks.enqueueJob.mockResolvedValue({ id: "job_1" });
  jobMocks.claimNextJob.mockReset();
  jobMocks.claimNextJob.mockResolvedValue({
    id: "job_1", attempts: 1, maxAttempts: 2,
    payload: { reason: "manual", requestedAt: new Date().toISOString() },
  });
  jobMocks.heartbeatJob.mockReset();
  jobMocks.heartbeatJob.mockResolvedValue({ count: 1 });
  jobMocks.completeJob.mockReset();
  jobMocks.completeJob.mockResolvedValue({ count: 1 });
  jobMocks.failJob.mockReset();
  jobMocks.failJob.mockResolvedValue({ count: 1 });
  alertCountMock.mockReset();
  alertCountMock.mockResolvedValue(0);
  commandFailureCountMock.mockReset();
  commandFailureCountMock.mockResolvedValue(0);
  playbookFailureCountMock.mockReset();
  playbackFailureCountMockResolveSafe(playbookFailureCountMock);
  serverCountMock.mockReset();
  serverCountMock.mockResolvedValue(0);
  backupFailureCountMock.mockReset();
  backupFailureCountMock.mockResolvedValue(0);
  aiOpsLogCountMock.mockReset();
  aiOpsLogCountMock.mockResolvedValue(0);
  aiOpsLogDeleteManyMock.mockReset();
  aiOpsLogDeleteManyMock.mockResolvedValue({ count: 0 });
  pruneJobsMock.mockReset();
  pruneJobsMock.mockResolvedValue({ pruned: 0 });
  getSettingMock.mockReset();
  getSettingMock.mockResolvedValue(null);
  providerFindFirstMock.mockReset();
  providerFindFirstMock.mockResolvedValue(null);
  sendChatRequestMock.mockReset();
  vi.mocked(prisma.aiOpsLog.findFirst).mockReset().mockResolvedValue(null);
});

function playbackFailureCountMockResolveSafe(mock: ReturnType<typeof vi.fn>) {
  mock.mockResolvedValue(0);
}

afterEach(() => {
  stopAiOpsScanWorkerForTests();
});

export {
  jobMocks, alertCountMock, commandFailureCountMock, playbookFailureCountMock, serverCountMock, backupFailureCountMock,
  aiOpsLogCountMock, aiOpsLogDeleteManyMock, pruneJobsMock, getSettingMock, providerFindFirstMock, sendChatRequestMock,
  latestSamplesMock, cleanupCandidates, alertJobs, boundProvider, configureProvider, platformLocale,
};
