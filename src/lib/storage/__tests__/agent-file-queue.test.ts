import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST as pollFilesRoute } from "@/app/api/agent/v1/files/route";
import { callFileAgent, FILE_AGENT_CLAIM_LEASE_MS, parseFileCredential, pollFileAgent } from "../agent-file-queue";

const { db, delay } = vi.hoisted(() => ({
  db: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    agentFileWriteFence: { deleteMany: vi.fn() },
    agentInstallSlot: { findFirst: vi.fn() },
    agentFileShare: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
    },
    setting: {
      deleteMany: vi.fn(),
    },
    agentFileCall: {
      count: vi.fn(), create: vi.fn(), findUnique: vi.fn(), deleteMany: vi.fn(),
      findFirst: vi.fn(), updateMany: vi.fn(),
    },
  },
  delay: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("node:timers/promises", () => ({ setTimeout: delay }));

const channel = { id: "share", tokenHash: "token-hash", writable: true };
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  db.$transaction.mockImplementation(work => work(db));
  db.agentInstallSlot.findFirst.mockResolvedValue(null);
  db.$queryRaw.mockResolvedValue([{ ...channel, seenAt: new Date() }]);
  db.agentFileShare.findUnique.mockResolvedValue(channel);
});

describe("caller timeout on the file Agent queue", () => {
  beforeEach(() => {
    db.agentFileCall.count.mockResolvedValue(0);
    db.agentFileCall.create.mockResolvedValue({ id: "job" });
    db.agentFileCall.findUnique.mockResolvedValue({ result: null });
    delay.mockImplementation(async () => vi.setSystemTime(Date.now() + 10 * 60_000));
  });

  it("refuses the publish handoff if ownership is lost during channel admission", async () => {
    const loss = new AbortController();
    db.agentFileCall.count.mockImplementationOnce(async () => {
      loss.abort(new Error("mutation lock lost"));
      return 0;
    });
    await expect(callFileAgent("node", channel, { op: "publish" }, () => loss.signal.throwIfAborted()))
      .rejects.toThrow("mutation lock lost");
    expect(db.agentFileCall.create).not.toHaveBeenCalled();
  });

  it.each([null, { tokenHash: "replacement" }])("reports an unknown write outcome if the pairing changed to %j", async (current) => {
    db.agentFileCall.findUnique.mockResolvedValueOnce({ result: { offset: 19 } });
    db.agentFileShare.findUnique.mockResolvedValueOnce(current);
    await expect(callFileAgent("node", channel, { op: "publish" })).rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN" });
  });

  it.each(["copy", "copy-step", "publish", "chunk", "begin", "mkdir", "rename-exclusive", "rmdir", "delete"])("retains a claimed %s while its receipt is outstanding", async op => {
    db.$queryRaw.mockResolvedValueOnce([{ ...channel, seenAt: new Date() }]).mockResolvedValueOnce([{ claimed: true, result: null }]);
    await expect(callFileAgent("node", channel, { op })).rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN" });
    expect(db.agentFileCall.deleteMany).not.toHaveBeenCalled();
  });

  it("cancels only a write proved unclaimed under the deadline lock", async () => {
    db.$queryRaw.mockResolvedValueOnce([{ ...channel, seenAt: new Date() }]).mockResolvedValueOnce([{ claimed: false, result: null }]);
    await expect(callFileAgent("node", channel, { op: "publish" })).rejects.toMatchObject({ name: "BusinessError" });
    expect(db.agentFileCall.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { id: "job" } });
  });

  it("consumes a receipt that wins the race with the timeout", async () => {
    db.$queryRaw.mockResolvedValueOnce([{ ...channel, seenAt: new Date() }]).mockResolvedValueOnce([{ claimed: true, result: { offset: 42 } }]);
    await expect(callFileAgent("node", channel, { op: "publish" })).resolves.toEqual({ offset: 42 });
    expect(db.agentFileCall.deleteMany).toHaveBeenCalledOnce();
  });

  it("cancels unclaimed writes after a transient polling error", async () => {
    db.agentFileCall.findUnique.mockRejectedValueOnce(new Error("connection lost"));
    db.$queryRaw.mockResolvedValueOnce([{ ...channel, seenAt: new Date() }]).mockResolvedValueOnce([{ claimed: false, result: null }]);
    await expect(callFileAgent("node", channel, { op: "publish" })).rejects.toMatchObject({ name: "BusinessError" });
    expect(db.agentFileCall.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { id: "job" } });
  });

  it("preserves evidence when the deadline check cannot establish the outcome", async () => {
    db.$queryRaw.mockResolvedValueOnce([{ ...channel, seenAt: new Date() }]).mockRejectedValueOnce(new Error("connection lost"));
    await expect(callFileAgent("node", channel, { op: "publish" })).rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN" });
    expect(db.agentFileCall.deleteMany).not.toHaveBeenCalled();
  });

  it("reports an unknown outcome for a vanished write on the same pairing", async () => {
    db.agentFileCall.findUnique.mockResolvedValueOnce(null);
    db.$queryRaw.mockResolvedValueOnce([{ ...channel, seenAt: new Date() }]).mockResolvedValueOnce([]);
    await expect(callFileAgent("node", channel, { op: "publish" })).rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN" });
    expect(db.agentFileCall.deleteMany).not.toHaveBeenCalled();
  });

  it.each(["stat", "list", "read", "checksum"])("releases a timed-out %s immediately", async op => {
    await expect(callFileAgent("node", channel, { op })).rejects.toMatchObject({ name: "BusinessError" });
    expect(db.agentFileCall.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { id: "job" } });
  });
});

describe("file Agent claim renewal", () => {
  it("keeps a suspended pairing idle without claiming work and rejects a revoked pairing", async () => {
    const token = `vcf_${"a".repeat(20)}_${"b".repeat(64)}`;
    const rootIdentity = `v2:${"c".repeat(64)}`;
    const poll = () => pollFilesRoute(new Request("https://hub.test/api/agent/v1/files", {
      method: "POST", headers: { authorization: "Bearer " + token },
      body: JSON.stringify({ rootIdentity, writable: true }),
    }));
    db.agentFileShare.findFirst.mockResolvedValue({ id: channel.id });
    db.$queryRaw.mockResolvedValueOnce([{ ...channel, rootIdentity, suspended: true }]);
    const suspended = await poll();
    expect(suspended.status).toBe(200);
    expect(await suspended.json()).toEqual({ job: null });
    db.$queryRaw.mockResolvedValueOnce([]);
    expect((await poll()).status).toBe(401);
    expect(db.agentFileCall.findFirst).not.toHaveBeenCalled();
    expect(db.agentFileCall.updateMany).not.toHaveBeenCalled();
  });

  it("renews an expired lease on the same COPY without changing the wire operation or deadline", async () => {
    const now = Date.now();
    const operation = { op: "copy", path: "source", destination: "destination" };
    const expiresAt = new Date(now + 20_000);
    db.agentFileCall.findFirst.mockResolvedValue({ id: "job", payload: { ...operation, claimLeaseUntilMs: now }, expiresAt });
    db.agentFileCall.updateMany.mockResolvedValue({ count: 1 });

    const reply = await pollFileAgent(channel.tokenHash, "root", true, undefined, 2);

    expect(reply).toEqual({ job: { id: "job", operation, remainingMs: 20_000 } });
    expect(db.agentFileCall.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: "job", shareId: channel.id, tokenHash: channel.tokenHash,
        result: { equals: Prisma.DbNull }, expiresAt: { gt: new Date(now) },
        OR: [{ claimed: false }, { payload: { path: ["claimLeaseUntilMs"], lte: now } }],
      },
      data: { claimed: true, payload: { ...operation, claimLeaseUntilMs: now + FILE_AGENT_CLAIM_LEASE_MS } },
    });
  });

  it("withholds a delivery whose deadline passes while committing the claim", async () => {
    const expiresAt = new Date(Date.now() + 1);
    db.agentFileCall.findFirst.mockResolvedValue({ id: "job", payload: { op: "copy" }, expiresAt });
    db.agentFileCall.updateMany.mockImplementationOnce(async () => {
      vi.setSystemTime(expiresAt);
      return { count: 1 };
    });

    expect(await pollFileAgent(channel.tokenHash, "root", true, undefined, 2)).toEqual({ job: null });
  });

  it("maps an unknown receipt to UploadOutcomeUnknownError and keeps the durable write fence", async () => {
    db.agentFileCall.count.mockResolvedValue(0);
    db.agentFileCall.create.mockResolvedValue({ id: "job-unknown" });
    db.agentFileCall.findUnique.mockResolvedValue({ result: { error: "unknown" } });

    await expect(callFileAgent("node", channel, { op: "rename", path: "a", destination: "b" }))
      .rejects.toMatchObject({ name: "UploadOutcomeUnknownError" });

    db.$queryRaw.mockResolvedValueOnce([{ ...channel, serverId: "srv-1", seenAt: new Date(), rootIdentity: "root" }]);
    db.$queryRaw.mockResolvedValueOnce([]);
    db.agentFileCall.findFirst.mockResolvedValueOnce({ payload: { op: "rename" }, expiresAt: new Date(Date.now() + 30_000) });
    db.agentFileCall.updateMany.mockResolvedValueOnce({ count: 1 });
    db.agentFileCall.findFirst.mockResolvedValueOnce(null);

    await pollFileAgent(channel.tokenHash, "root", true, { id: "job-unknown", result: { error: "unknown" } }, 2);
    expect(db.agentFileWriteFence.deleteMany).not.toHaveBeenCalled();
    expect(db.setting.deleteMany).not.toHaveBeenCalled();

    db.$queryRaw.mockResolvedValueOnce([{ ...channel, serverId: "srv-1", seenAt: new Date(), rootIdentity: "root" }]);
    db.$queryRaw.mockResolvedValueOnce([]);
    db.agentFileCall.findFirst.mockResolvedValueOnce({ payload: { op: "rename" }, expiresAt: new Date(Date.now() + 30_000) });
    db.agentFileCall.updateMany.mockResolvedValueOnce({ count: 1 });
    db.agentFileCall.findFirst.mockResolvedValueOnce(null);

    await pollFileAgent(channel.tokenHash, "root", true, { id: "job-ok", result: {} }, 2);
    expect(db.agentFileWriteFence.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: {
      serverId: "srv-1", callId: "job-ok", tokenHash: channel.tokenHash, OR: [{ shareId: channel.id }, { shareId: null }],
    } });
    expect(db.setting.deleteMany).toHaveBeenCalledOnce();
  });

  it("accepts error: 'unknown' receipts through POST /api/agent/v1/files without returning 400", async () => {
    const rawToken = `vcf_${"a".repeat(20)}_${"b".repeat(64)}`;
    const tokenHash = parseFileCredential(`Bearer ${rawToken}`)!;
    db.agentFileShare.findFirst.mockResolvedValueOnce({ id: channel.id });
    db.$queryRaw.mockResolvedValueOnce([{ ...channel, tokenHash, serverId: "srv-1", seenAt: new Date(), rootIdentity: `v2:${"c".repeat(64)}` }]);
    db.$queryRaw.mockResolvedValueOnce([]);
    db.agentFileCall.findFirst.mockResolvedValueOnce({ payload: { op: "rename" }, expiresAt: new Date(Date.now() + 30_000) });
    db.agentFileCall.updateMany.mockResolvedValueOnce({ count: 1 });
    db.agentFileCall.findFirst.mockResolvedValueOnce(null);

    const response = await pollFilesRoute(
      new Request("http://127.0.0.1:3000/api/agent/v1/files", {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          rootIdentity: `v2:${"c".repeat(64)}`,
          writable: true,
          deliveryVersion: 2,
          receipt: { id: "job-unknown", result: { offset: 0, error: "unknown" } },
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ job: null });
    expect(db.setting.deleteMany).not.toHaveBeenCalled();
  });
});
