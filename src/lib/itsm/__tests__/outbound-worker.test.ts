import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { jobMocks, deliveryMock } = vi.hoisted(() => ({
  jobMocks: {
    claimNextJob: vi.fn(),
    heartbeatJob: vi.fn(),
    completeJob: vi.fn(),
    failJob: vi.fn(),
    failJobTerminal: vi.fn(),
  },
  deliveryMock: vi.fn(),
}));

vi.mock("@/lib/job/service", () => jobMocks);
vi.mock("../service-outbound", () => ({ deliverQueuedEvent: deliveryMock }));

const { runItsmOutboundWorkerOnce, stopItsmOutboundWorkerForTests } =
  await import("../outbound-worker");

const validPayload = { eventId: "event-1" };

describe("ITSM outbound worker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stopItsmOutboundWorkerForTests();
    jobMocks.claimNextJob.mockResolvedValue({ id: "job-1", attempts: 2, payload: validPayload });
    jobMocks.heartbeatJob.mockResolvedValue({ count: 1 });
    jobMocks.completeJob.mockResolvedValue({ count: 1 });
    jobMocks.failJob.mockResolvedValue({ count: 1 });
    jobMocks.failJobTerminal.mockResolvedValue({ count: 1 });
    deliveryMock.mockResolvedValue({ sent: 2, failed: 0 });
  });

  it("completes a durable job after all connections accept the event", async () => {
    await expect(runItsmOutboundWorkerOnce()).resolves.toBe(true);

    expect(deliveryMock).toHaveBeenCalledWith("event-1", { signal: expect.any(AbortSignal) });
    expect(jobMocks.completeJob).toHaveBeenCalledWith(
      "job-1",
      expect.stringContaining(":itsm-outbound:"),
      { sent: 2, failed: 0 },
      2,
    );
    expect(jobMocks.failJob).not.toHaveBeenCalled();
  });

  it("retries when any connection fails and does not mark the job complete", async () => {
    deliveryMock.mockResolvedValue({ sent: 1, failed: 1 });

    await expect(runItsmOutboundWorkerOnce()).resolves.toBe(true);

    expect(jobMocks.failJob).toHaveBeenCalledWith(
      "job-1",
      expect.stringContaining(":itsm-outbound:"),
      encodeStructuredMessage({ code: "backend.stored.itsmFailed", params: { failed: 1, sent: 1 } }),
      { attempts: 2, retryAfterMs: 60_000 },
    );
    expect(jobMocks.completeJob).not.toHaveBeenCalled();
  });

  it("does not try again what was sent and got no answer: that waits for a person", async () => {
    deliveryMock.mockResolvedValue({ sent: 0, failed: 1, unanswered: true });
    await expect(runItsmOutboundWorkerOnce()).resolves.toBe(true);
    expect(jobMocks.failJob).not.toHaveBeenCalled();
    expect(jobMocks.failJobTerminal.mock.calls[0]?.[2]).toBe(encodeStructuredMessage({ code: "backend.stored.itsmNoAnswer" }));
  });

  it("ends a job that names no outbox event at once instead of retrying it", async () => {
    // The ticket snapshot earlier releases queued; the upgrade settles those, so nothing here can deliver one.
    jobMocks.claimNextJob.mockResolvedValue({ id: "job-2", attempts: 2, payload: { ticketId: "ticket-1" } });

    await expect(runItsmOutboundWorkerOnce()).resolves.toBe(true);

    expect(deliveryMock).not.toHaveBeenCalled();
    expect(jobMocks.failJob).not.toHaveBeenCalled();
    expect(jobMocks.failJobTerminal.mock.calls[0]?.slice(0, 3)).toEqual([
      "job-2", expect.stringContaining(":itsm-outbound:"), encodeStructuredMessage({ code: "backend.stored.itsmMissing" }),
    ]);
  });

  it("returns false when no outbound job is ready", async () => {
    jobMocks.claimNextJob.mockResolvedValue(null);
    await expect(runItsmOutboundWorkerOnce()).resolves.toBe(false);
    expect(deliveryMock).not.toHaveBeenCalled();
  });
});
