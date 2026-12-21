import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const prisma = {
    commandRequest: { findFirst: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
    commandTarget: { updateMany: vi.fn() },
    executionLog: { create: vi.fn() },
    $transaction: vi.fn(),
  };
  return { prisma, publish: vi.fn(), report: vi.fn(), logError: vi.fn() };
});

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: mocks.publish }));
vi.mock("../outcome-hooks", () => ({ reportCommandOutcome: mocks.report }));
vi.mock("../output-masker-settings", () => ({ maskOutputAtRestFor: async (output: unknown) => output }));
vi.mock("../service-execution", () => ({ cancelActiveCommandChild: () => false }));
vi.mock("@/lib/logging", () => ({
  createLogger: () => ({ error: mocks.logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

import { cancelCommandRequest } from "../request-cancellation";

describe("a committed cancellation whose journal line cannot be written", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.$transaction.mockImplementation(async (work: (tx: typeof mocks.prisma) => unknown) => work(mocks.prisma));
    mocks.prisma.commandRequest.findFirst.mockResolvedValue({
      id: "req", status: "APPROVED", requesterId: "u", teamId: "team", targets: [{ id: "t", status: "APPROVED" }],
    });
    mocks.prisma.commandRequest.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.commandTarget.updateMany.mockResolvedValue({ count: 1 });
    mocks.prisma.commandRequest.findUniqueOrThrow.mockResolvedValue({ id: "req", status: "CANCELLED" });
    mocks.prisma.executionLog.create.mockRejectedValue(new Error("connection reset"));
  });

  it("still answers that it took, refreshes the task centre, reports the outcome and logs the lost line", async () => {
    await expect(cancelCommandRequest({ commandRequestId: "req", actorId: "system:playbook-timeout", source: "TIMEOUT" }))
      .resolves.toEqual({ id: "req", status: "CANCELLED" });
    // Who won was committed with the status before the journal was attempted.
    expect(mocks.prisma.commandRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "CANCELLED", cancellationSource: "TIMEOUT" }),
    }));
    expect(mocks.publish).toHaveBeenCalledWith(expect.objectContaining({ source: "command", teamId: "team", ownerUserId: "u" }));
    expect(mocks.report).toHaveBeenCalledWith("req");
    expect(mocks.logError).toHaveBeenCalledWith("Committed command cancellation left no journal line", expect.any(Error), { commandRequestId: "req" });
  });
});
