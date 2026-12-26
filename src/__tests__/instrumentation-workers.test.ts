// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const boot = vi.hoisted(() => ({
  outcomes: vi.fn(), loadWorkers: vi.fn(), start: vi.fn(), probe: vi.fn(), error: vi.fn(), info: vi.fn(),
}));
vi.mock("@/lib/monitoring/sentry.server", () => ({ registerServerSentry: vi.fn() }));
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ error: boot.error, info: boot.info }) }));
vi.mock("@/lib/settings/prime", () => ({ primeSettingCaches: vi.fn() }));
vi.mock("@/lib/ai/chat-generation", () => ({ releaseAbandonedGenerations: async () => 0 }));
vi.mock("@/lib/auth/bootstrap", () => ({ verifyAdminPasswordConsistency: async () => ({ ok: true }) }));
vi.mock("@/lib/server/direct-gateway-probe", () => ({ scheduleDirectGatewayExposureProbe: boot.probe }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VITEST", "false");
  vi.stubEnv("VCONTROLHUB_WORKERS_DISABLED", "false");
  vi.doMock("@/lib/composition/command-outcomes", () => {
    boot.outcomes();
    return {};
  });
  vi.doMock("@/lib/composition/worker-startup", () => {
    boot.loadWorkers();
    return { startWorkerLifecycle: boot.start };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("@/lib/composition/worker-startup");
  vi.doUnmock("@/lib/composition/command-outcomes");
});

it.each([
  ["VCONTROLHUB_WORKERS_DISABLED", "yes", "disabled"],
  ["VITEST", "true", "test"],
  ["NODE_ENV", "test", "test"],
])("registers command outcomes without importing workers when %s=%s", async (variable, value, reason) => {
  vi.stubEnv(variable, value);
  const { register } = await import("../instrumentation-node");
  await register();
  expect(boot.outcomes).toHaveBeenCalledOnce();
  expect(boot.loadWorkers).not.toHaveBeenCalled();
  expect(boot.info).toHaveBeenCalledWith("worker startup skipped", { reason });
  expect(boot.probe).toHaveBeenCalledOnce();
});

it("registers command outcomes before loading and starting in-process workers", async () => {
  const { register } = await import("../instrumentation-node");
  await register();
  expect(boot.outcomes).toHaveBeenCalledBefore(boot.loadWorkers);
  expect(boot.start).toHaveBeenCalledOnce();
  expect(boot.error).not.toHaveBeenCalled();
});

it("keeps web startup running after an in-process worker fails", async () => {
  const failure = new Error("worker failed");
  boot.start.mockRejectedValueOnce(failure);
  const { register } = await import("../instrumentation-node");
  await register();
  expect(boot.outcomes).toHaveBeenCalledOnce();
  expect(boot.error).toHaveBeenCalledWith("Worker lifecycle startup failed", failure);
  expect(boot.probe).toHaveBeenCalledOnce();
});
