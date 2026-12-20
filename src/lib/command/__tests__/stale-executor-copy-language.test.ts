// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setBackgroundCopyLocale } from "@/lib/i18n/api-copy";
import { en, zh } from "@/lib/i18n/dictionaries/ops-hardening-api";

const { db, tx } = vi.hoisted(() => {
  const tx = {
    commandRequest: { updateMany: vi.fn() },
    commandTarget: { updateMany: vi.fn() },
    executionLog: { create: vi.fn() },
  };
  return {
    tx,
    db: {
      commandRequest: { findMany: vi.fn() },
      job: { findMany: vi.fn() },
      serverAgentJob: { findMany: vi.fn() },
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    },
  };
});

vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/command/service-execution", () => ({
  COMMAND_WORKER_ID: "worker", enqueueApprovedCommandExecution: vi.fn(), getCommandRuntimeConfigValues: async () => ({ staleRunningAfterMs: 1000 }),
}));
vi.mock("@/lib/command/output-masker-settings", () => ({
  maskOutputAtRestFor: async (output: { stdout: string | null; stderr: string | null }) => output,
}));
vi.mock("@/lib/command/outcome-hooks", () => ({ reportCommandOutcome: vi.fn() }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));

const { recoverStaleRunningCommandRequests } = await import("@/lib/command/service-recovery");

/** A RUNNING request whose executor stopped sending heartbeats, with one target still running. */
const lostRequest = {
  id: "request", status: "RUNNING", teamId: "team", requesterId: "user", executionEpoch: 0, canaryFirst: false, stopOnFailure: false,
  haltReason: null, workerId: "gone", workerHeartbeatAt: new Date(0),
  targets: [{ id: "target", status: "RUNNING", dispatchOrder: 0, executionChannel: "SSH", sshDispatchedAt: new Date(0), outcomeUnknown: false, startedAt: new Date(0), skipReason: null }],
};

async function storedStderr(locale: "zh" | "en") {
  setBackgroundCopyLocale(locale);
  await recoverStaleRunningCommandRequests();
  return (tx.commandTarget.updateMany.mock.lastCall?.[0] as { data: { stderr: string } }).data.stderr;
}

describe("a target whose executor was lost", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.commandRequest.findMany.mockResolvedValue([lostRequest]);
    db.job.findMany.mockResolvedValue([]);
    db.serverAgentJob.findMany.mockResolvedValue([]);
    tx.commandRequest.updateMany.mockResolvedValue({ count: 1 });
  });
  afterEach(() => setBackgroundCopyLocale(undefined));

  it("keeps a stderr in the platform's language, never a fixed English sentence", async () => {
    // The sweep runs in the worker, which has no reader to ask: the stored text is in the platform's language.
    expect(await storedStderr("zh")).toBe(zh["backend.command.staleUnknownStderr"]);
    expect(await storedStderr("en")).toBe(en["backend.command.staleUnknownStderr"]);
    expect(zh["backend.command.staleUnknownStderr"]).not.toBe(en["backend.command.staleUnknownStderr"]);
    expect(tx.commandTarget.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", exitCode: 255, outcomeUnknown: true }),
    }));
  });
});
