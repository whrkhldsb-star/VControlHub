// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { runCommandExecutionJobWorkerOnce } from "../execution-worker";

const jobs = vi.hoisted(() => ({
  claimNextJob: vi.fn(), heartbeatJob: vi.fn(), completeJob: vi.fn(), failJob: vi.fn(), failJobTerminal: vi.fn(),
}));
const commands = vi.hoisted(() => ({ executeAndFinalizeCommand: vi.fn(), markCommandExecutionFailed: vi.fn() }));
vi.mock("@/lib/job/service", () => jobs);
vi.mock("../service-execution", () => commands);
vi.mock("@/lib/db", () => ({ prisma: {} }));

beforeEach(() => {
  vi.resetAllMocks();
  jobs.claimNextJob.mockResolvedValue({
    id: "job", type: "command.execution", attempts: 2, maxAttempts: 2,
    payload: { commandRequestId: "request", executionEpoch: 7 },
  });
  jobs.heartbeatJob.mockResolvedValue({ count: 1 });
  jobs.failJob.mockResolvedValue({ count: 1 });
  jobs.failJobTerminal.mockResolvedValue({ count: 1 });
});

it("records cancellation against the job attempt while dispatch uses the command epoch", async () => {
  commands.executeAndFinalizeCommand.mockResolvedValue({ status: "CANCELLED" });
  expect(await runCommandExecutionJobWorkerOnce()).toBe(true);
  expect(commands.executeAndFinalizeCommand).toHaveBeenCalledExactlyOnceWith("request", expect.any(AbortSignal), 7);
  expect(jobs.failJobTerminal).toHaveBeenCalledExactlyOnceWith("job", expect.any(String), expect.stringContaining("CANCELLED"), {
    attempts: 2, result: { commandRequestId: "request", status: "CANCELLED" },
  });
  expect(commands.markCommandExecutionFailed).not.toHaveBeenCalled();
  expect(jobs.completeJob).not.toHaveBeenCalled();
});

it("uses the original command epoch for execution failure recovery", async () => {
  const failed = new Error("executor unavailable");
  commands.executeAndFinalizeCommand.mockRejectedValue(failed);
  await runCommandExecutionJobWorkerOnce();
  expect(commands.markCommandExecutionFailed).toHaveBeenCalledExactlyOnceWith("request", failed, 7);
  expect(jobs.failJob).toHaveBeenCalledExactlyOnceWith("job", expect.any(String), failed.message, { attempts: 2 });
});

it("keeps an already finalized command intact when job settlement loses its response", async () => {
  commands.executeAndFinalizeCommand.mockResolvedValue({ status: "COMPLETED" });
  jobs.completeJob.mockRejectedValue(new Error("response lost"));
  await runCommandExecutionJobWorkerOnce();
  expect(jobs.completeJob).toHaveBeenCalledExactlyOnceWith("job", expect.any(String), {
    commandRequestId: "request", status: "COMPLETED",
  }, 2);
  expect(commands.markCommandExecutionFailed).not.toHaveBeenCalled();
  expect(jobs.failJob).not.toHaveBeenCalled();
  expect(jobs.failJobTerminal).not.toHaveBeenCalled();
});
