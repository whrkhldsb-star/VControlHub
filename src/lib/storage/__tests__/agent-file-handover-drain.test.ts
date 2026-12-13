import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callFileAgent, pollFileAgent } from "../agent-file-queue";

const { db, delay } = vi.hoisted(() => ({
  db: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    agentFileWriteFence: { deleteMany: vi.fn() },
    agentInstallSlot: { findFirst: vi.fn() },
    agentFileShare: { findUnique: vi.fn(), update: vi.fn() },
    setting: { deleteMany: vi.fn() },
    agentFileCall: { count: vi.fn(), create: vi.fn(), findUnique: vi.fn(), deleteMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  },
  delay: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("node:timers/promises", () => ({ setTimeout: delay }));

const channel = { id: "share", tokenHash: "token-hash", writable: true };
const live = (extra: Record<string, unknown> = {}) => [{ ...channel, serverId: "srv-1", seenAt: new Date(), rootIdentity: "root", ...extra }];

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  db.$transaction.mockImplementation(work => work(db));
  db.$queryRaw.mockResolvedValue(live());
  db.agentInstallSlot.findFirst.mockResolvedValue(null);
  db.agentFileShare.findUnique.mockResolvedValue(channel);
  db.agentFileCall.count.mockResolvedValue(0);
  db.agentFileCall.create.mockResolvedValue({ id: "job" });
  delay.mockImplementation(async () => vi.setSystemTime(Date.now() + 10 * 60_000));
});

describe("file Agent during a staged credential handover", () => {
  // The staged slot is read in its own statement, once the channel's server row is locked.
  const staged = { id: "slot" };

  it("refuses a new write before queueing it, and still serves reads", async () => {
    db.agentInstallSlot.findFirst.mockResolvedValue(staged);
    await expect(callFileAgent("node", channel, { op: "publish" })).rejects.toMatchObject({ name: "ConflictError" });
    expect(db.agentFileCall.create).not.toHaveBeenCalled();

    db.agentFileCall.findUnique.mockResolvedValueOnce({ result: { entries: [] } });
    await expect(callFileAgent("node", channel, { op: "list", path: "/" })).resolves.toEqual({ entries: [] });
    expect(db.agentFileCall.create).toHaveBeenCalledOnce();
  });

  it("delivers reads and resumes claimed writes, but claims no new write", async () => {
    db.agentInstallSlot.findFirst.mockResolvedValueOnce(staged);
    db.agentFileCall.findFirst.mockResolvedValueOnce(null);
    expect(await pollFileAgent(channel.tokenHash, "root", true, undefined, 2)).toEqual({ job: null });
    const where = db.agentFileCall.findFirst.mock.calls[0]![0].where;
    expect(where.OR[0]).toEqual({ claimed: false, OR: ["stat", "list", "read", "checksum"].map(op => ({ payload: { path: ["op"], equals: op } })) });
    expect(where.OR[1]).toEqual({ payload: { path: ["claimLeaseUntilMs"], lte: Date.now() } });
    expect(where.result).toEqual({ equals: Prisma.DbNull });
  });
});

describe("a write outcome that is already known", () => {
  it("stays unknown when cleanup fails afterwards", async () => {
    db.agentFileCall.findUnique.mockResolvedValueOnce({ result: { offset: 19 } });
    db.agentFileShare.findUnique.mockResolvedValueOnce({ tokenHash: "replacement" });
    db.agentFileCall.deleteMany.mockRejectedValueOnce(new Error("connection lost"));
    await expect(callFileAgent("node", channel, { op: "publish" })).rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN" });
  });

  it("reads as unknown, not as a retryable failure, when the pairing cannot be checked", async () => {
    db.agentFileCall.findUnique.mockResolvedValueOnce({ result: { offset: 19 } });
    db.agentFileShare.findUnique.mockRejectedValueOnce(new Error("connection lost"));
    await expect(callFileAgent("node", channel, { op: "publish" })).rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN" });

    db.agentFileCall.findUnique.mockResolvedValueOnce({ result: { size: 1 } });
    db.agentFileShare.findUnique.mockRejectedValueOnce(new Error("connection lost"));
    await expect(callFileAgent("node", channel, { op: "stat", path: "a" })).rejects.toThrow("connection lost");
  });

  it("keeps a successful result when only the cleanup fails", async () => {
    db.agentFileCall.findUnique.mockResolvedValueOnce({ result: { offset: 7 } });
    db.agentFileCall.deleteMany.mockRejectedValueOnce(new Error("connection lost"));
    await expect(callFileAgent("node", channel, { op: "publish" })).resolves.toEqual({ offset: 7 });
  });
});
