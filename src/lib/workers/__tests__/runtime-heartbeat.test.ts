// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startWorkerRuntimeHeartbeat, stopWorkerRuntimeHeartbeat } from "../runtime-heartbeat";
import { getWorkerDefinitions } from "../definitions";

const io = vi.hoisted(() => ({
  deleteMany: vi.fn(), createMany: vi.fn(), updateMany: vi.fn(), error: vi.fn(), warn: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: { workerRuntime: io } }));
vi.mock("@/lib/config/env", () => ({ config: { app: { hostname: "worker" } } }));
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ error: io.error, warn: io.warn }) }));

const fleet: Parameters<typeof startWorkerRuntimeHeartbeat>[0] = { started: ["backup"], failed: [] };

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  io.deleteMany.mockResolvedValue({ count: 0 });
  io.createMany.mockResolvedValue({ count: getWorkerDefinitions().length });
  io.updateMany.mockResolvedValue({ count: 1 });
});
afterEach(async () => {
  await stopWorkerRuntimeHeartbeat();
  vi.useRealTimers();
});

it("skips overlapping heartbeats, recovers from a rejected write and resumes the normal cadence", async () => {
  const held = Promise.withResolvers<{ count: number }>();
  io.updateMany.mockReturnValueOnce(held.promise);
  await startWorkerRuntimeHeartbeat(fleet);
  expect(io.createMany).toHaveBeenCalledOnce();
  expect(io.createMany.mock.calls[0]![0].data).toHaveLength(getWorkerDefinitions().length);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(io.updateMany).toHaveBeenCalledOnce();
  held.reject(new Error("temporarily unavailable"));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(io.error).toHaveBeenCalledOnce();
  expect(io.updateMany).toHaveBeenCalledTimes(2);
  expect(io.updateMany).toHaveBeenLastCalledWith({
    where: { instanceId: expect.any(String), workerId: { in: ["backup"] }, status: { not: "STOPPED" } },
    data: { lastHeartbeatAt: new Date(), status: "RUNNING", lastError: null },
  });
  expect(io.createMany).toHaveBeenCalledOnce();
});

it("retires a late registration without installing another timer or stopping its replacement", async () => {
  const inserted = Promise.withResolvers<{ count: number }>();
  const writing = Promise.withResolvers<void>();
  io.createMany.mockImplementationOnce(() => {
    writing.resolve();
    return inserted.promise;
  });
  const first = startWorkerRuntimeHeartbeat(fleet);
  await writing.promise;
  const oldId = io.createMany.mock.calls[0]![0].data[0].instanceId;
  await startWorkerRuntimeHeartbeat(fleet);
  const currentId = io.createMany.mock.calls[1]![0].data[0].instanceId;
  expect(currentId).toMatch(new RegExp(`^worker:${process.pid}:[a-f0-9-]{36}$`));
  expect(currentId).not.toBe(oldId);
  inserted.resolve({ count: 1 });
  await first;
  expect(io.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
    where: expect.objectContaining({ instanceId: oldId }),
    data: expect.objectContaining({ status: "STOPPED" }),
  }));
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(io.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
    where: expect.objectContaining({ instanceId: currentId }),
    data: expect.objectContaining({ status: "RUNNING" }),
  }));
});

it("never repairs the missing row of a generation stopped while its heartbeat was pending", async () => {
  const held = Promise.withResolvers<{ count: number }>();
  io.updateMany.mockReturnValueOnce(held.promise);
  await startWorkerRuntimeHeartbeat(fleet);
  await vi.advanceTimersByTimeAsync(15_000);
  await stopWorkerRuntimeHeartbeat();
  await startWorkerRuntimeHeartbeat(fleet);
  held.resolve({ count: 0 });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(io.createMany).toHaveBeenCalledTimes(2);
  expect(io.updateMany).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(1);
});

it("keeps an aborted registration closed if database cleanup resolves late", async () => {
  const cleanup = Promise.withResolvers<{ count: number }>();
  io.deleteMany.mockReturnValueOnce(cleanup.promise);
  const controller = new AbortController();
  const starting = startWorkerRuntimeHeartbeat(fleet, controller.signal);
  controller.abort();
  cleanup.resolve({ count: 0 });
  await starting;
  expect(io.createMany).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
