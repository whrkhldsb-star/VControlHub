import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  heartbeat: vi.fn(),
  complete: vi.fn(),
  fail: vi.fn(),
  cancel: vi.fn(),
  user: vi.fn(),
  permission: vi.fn(),
  membership: vi.fn(),
  token: vi.fn(),
  latest: vi.fn(),
  checkpoint: vi.fn(),
  copy: vi.fn(),
  transfer: vi.fn(),
  move: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    job: { findUnique: mocks.latest, updateMany: mocks.checkpoint },
    teamMember: { findUnique: mocks.membership },
    apiToken: { findFirst: mocks.token },
  },
}));
vi.mock("@/lib/job/service", () => ({
  claimNextJob: mocks.claim,
  heartbeatJob: mocks.heartbeat,
  completeJob: mocks.complete,
  failJob: mocks.fail,
  cancelJob: mocks.cancel,
}));
vi.mock("@/lib/auth/owner-session", () => ({ loadJobOwnerSession: mocks.user }));
vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: mocks.permission,
}));
vi.mock("../copy-operation", () => ({ copyFileEntry: mocks.copy }));
vi.mock("../transfer-operation", () => ({ leavesNode: async () => true, transferFileEntry: mocks.transfer }));
vi.mock("../move-operation", () => ({ executeMoveFile: mocks.move }));
vi.mock("../delete-operation", () => ({ executeDeleteFile: mocks.remove }));
import { FILE_OPERATION_CONCURRENCY, runFileOperationWorkerOnce } from "../operation-job";
import { FileOperationBusyError } from "../operation-schema";
import { FileOperationUncertainError } from "@/lib/storage";
const payload = {
  requestId: "89d25d27-5d36-4f9d-9350-c43fdd125114",
  action: "copy",
  fileEntryIds: ["a", "b"],
  targetDir: "destination",
  policy: "rename",
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.claim.mockResolvedValue({
    id: "job",
    attempts: 2,
    payload,
    createdBy: "user",
    teamId: "original-team",
  });
  mocks.latest.mockResolvedValue({ status: "RUNNING", payload });
  mocks.membership.mockResolvedValue({ userId: "user" });
  mocks.user.mockImplementation(async (_userId, teamId) => ({
    userId: "user",
    currentTeamId: teamId,
    roles: ["operator"],
  }));
  mocks.permission.mockReturnValue(true);
  mocks.checkpoint.mockResolvedValue({ count: 1 });
  mocks.heartbeat.mockResolvedValue({ count: 1 });
  mocks.complete.mockResolvedValue({ count: 1 });
  mocks.fail.mockResolvedValue({ count: 1 });
  mocks.cancel.mockResolvedValue({ count: 1 });
  mocks.copy.mockResolvedValue({ path: "destination/a", skipped: false });
});
/** The runner also passes the claimed attempt; these tests pin the job, worker and outcome. */
const settledWith = (mock: ReturnType<typeof vi.fn>) => (...args: unknown[]) =>
  expect(mock.mock.calls.map((call) => call.slice(0, args.length))).toContainEqual(args);
describe("durable file operation worker", () => {
  it("keeps file tasks within the submitting token's grants and stops on revocation between items", async () => {
    mocks.claim.mockResolvedValue({ id: "job", attempts: 1, createdBy: "user", teamId: "original-team", payload: { ...payload, apiTokenId: "token" } });
    mocks.user.mockResolvedValue({ userId: "user", currentTeamId: "original-team", roles: ["admin"] });
    mocks.token.mockResolvedValueOnce({ scopes: ["read", "storage:write"] }).mockResolvedValueOnce(null);

    await runFileOperationWorkerOnce();

    expect(mocks.token).toHaveBeenCalledTimes(2);
    expect(mocks.token).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "token", createdBy: "user", teamId: "original-team", revokedAt: null }),
    }));
    expect(mocks.copy).toHaveBeenCalledOnce();
    expect(mocks.copy.mock.calls[0]![0].session).toMatchObject({ roles: [], permissions: ["storage:write", "storage:read"] });
    expect(mocks.fail).toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });
  it("does not replay the previous folder's progress when the next item needs a heartbeat", async () => {
    vi.useFakeTimers();
    let visible: string | undefined;
    let duringSecond: string | undefined;
    mocks.heartbeat.mockImplementation(async (_job, _worker, { progress }) => {
      if (progress !== undefined) visible = progress;
      return { count: 1 };
    });
    mocks.checkpoint.mockImplementation(async ({ data }) => {
      visible = data.progress;
      return { count: 1 };
    });
    mocks.copy.mockImplementationOnce(async ({ onProgress }) => {
      await onProgress(3, 3);
      return { path: "destination/a", skipped: false };
    }).mockImplementationOnce(async () => {
      await vi.advanceTimersByTimeAsync(41_000);
      duringSecond = visible;
      return { path: "destination/b", skipped: false };
    });
    await runFileOperationWorkerOnce();
    expect(mocks.heartbeat.mock.calls.map(([, , options]) => options.progress)).toEqual([undefined, "0/2 (3/3)", undefined]);
    expect(duringSecond).toBe("1/2");
    expect(visible).toBe("2/2");
  });

  it("keeps ambiguous copy outcomes unconfirmed and excluded from safe retries", async () => {
    const checkpoints: unknown[] = [];
    mocks.checkpoint.mockImplementation(async ({ data }) => {
      checkpoints.push(JSON.parse(JSON.stringify(data)));
      return { count: 1 };
    });
    mocks.copy.mockRejectedValueOnce(
      new FileOperationUncertainError("inspect destination"),
    );
    await runFileOperationWorkerOnce();
    expect(checkpoints.at(-1)).toMatchObject({
      result: {
        items: [
          { id: "a", state: "running", error: "inspect destination" },
          { id: "b", state: "success" },
        ],
      },
    });
    expect(mocks.fail).toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });
  it("persists an in-flight checkpoint and individual results, keeping the original workspace", async () => {
    const checkpoints: unknown[] = [];
    mocks.checkpoint.mockImplementation(async ({ data }) => {
      checkpoints.push(JSON.parse(JSON.stringify(data)));
      return { count: 1 };
    });
    mocks.copy
      .mockResolvedValueOnce({ path: "destination/a", skipped: false })
      .mockRejectedValueOnce(new Error("disk full"));
    await runFileOperationWorkerOnce();
    expect(mocks.copy.mock.calls[0]![0].session.currentTeamId).toBe(
      "original-team",
    );
    expect(mocks.user).toHaveBeenCalledTimes(2);
    expect(checkpoints[0]).toMatchObject({
      result: { items: [{ id: "a", state: "running" }] },
    });
    expect(checkpoints.at(-1)).toMatchObject({
      result: {
        items: [
          { id: "a", state: "success" },
          { id: "b", state: "error", error: "disk full" },
        ],
      },
      progress: "2/2",
    });
    settledWith(mocks.fail)(
      "job",
      expect.any(String),
      encodeStructuredMessage({ code: "apiCopy.files.op.failedCount", params: { v0: 1 } }),
    );
    expect(mocks.complete).not.toHaveBeenCalled();
  });
  it("runs an administrator's job from the all-customers view, which has no customer", async () => {
    mocks.claim.mockResolvedValue({ id: "job", payload, createdBy: "admin", teamId: null });
    mocks.user.mockImplementation(async (_userId, teamId) => ({ userId: "admin", currentTeamId: teamId, roles: ["admin"] }));
    await runFileOperationWorkerOnce();
    expect(mocks.user).toHaveBeenCalledWith("admin", null);
    expect(mocks.copy).toHaveBeenCalledTimes(2);
    expect(mocks.copy.mock.calls[0]![0].session.currentTeamId).toBeNull();
    expect(mocks.complete).toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
  });
  it("does not execute queued mutations after permission revocation", async () => {
    mocks.permission.mockReturnValue(false);
    await runFileOperationWorkerOnce();
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.fail).toHaveBeenCalled();
  });
  it("stops when the original team membership is removed", async () => {
    mocks.user.mockResolvedValue(null);
    await runFileOperationWorkerOnce();
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.fail).toHaveBeenCalled();
  });
  it("honors cancellation before starting another item", async () => {
    mocks.latest
      .mockResolvedValueOnce({ status: "RUNNING", payload })
      .mockResolvedValueOnce({
        status: "RUNNING",
        payload: { ...payload, cancelRequested: true },
      });
    await runFileOperationWorkerOnce();
    expect(mocks.copy).toHaveBeenCalledTimes(1);
    expect(mocks.cancel).toHaveBeenCalledWith(
      "job",
      expect.objectContaining({ currentTeamId: "original-team" }),
      expect.objectContaining({ attempts: 2, status: "RUNNING", workerId: expect.any(String), leaseExpiresAt: { gt: expect.any(Date) } }),
    );
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
  });
  it("does not start writes if its checkpoint loses the job lease", async () => {
    mocks.checkpoint.mockResolvedValue({ count: 0 });
    await runFileOperationWorkerOnce();
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
  });
  it.each(["lease loss", "cancellation"])("keeps later receipts when a resumed move stops on %s", async (stop) => {
    const request = { ...payload, action: "move", fileEntryIds: ["a", "b", "c"], targetNodeId: "target" };
    const since = "2026-01-01T00:00:00.000Z";
    const a = { id: "a", state: "running", since, path: "destination/a" };
    const b = { id: "b", state: "success", path: "destination/b" };
    const c = { id: "c", state: "running", since, path: "destination/c", moveBinding: "tree", arrived: true, deleteBatchId: "batch" };
    const job = { id: "job", payload: request, createdBy: "user", teamId: "original-team" };
    mocks.claim.mockResolvedValue({ ...job, attempts: 2, result: { items: [{ ...a, error: "uncertain" }, b, c] } });
    mocks.latest.mockResolvedValueOnce({ payload: request }).mockResolvedValue({
      payload: { ...request, cancelRequested: stop === "cancellation" },
    });
    const saved: Array<{ progress: string; result: unknown }> = [];
    mocks.checkpoint.mockImplementation(async ({ data, where }) => {
      if (stop === "lease loss" && where.attempts === 2 && saved.length === 1) return { count: 0 };
      saved.push(structuredClone(data));
      return { count: 1 };
    });
    mocks.transfer.mockImplementation(async ({ fileEntryId, onProgress, resume }) => {
      if (fileEntryId === "a") await onProgress(1, 2);
      return { path: resume.root, skipped: false };
    });
    await runFileOperationWorkerOnce();
    expect(saved[0]).toMatchObject({ progress: "1/3 0/0B", result: { items: [a, b, c] } });
    expect(mocks.heartbeat.mock.calls[1]![2].progress).toBe("1/3 (1/2) 0/0B");
    expect(mocks.complete).not.toHaveBeenCalled();
    if (stop === "cancellation") {
      expect(mocks.cancel).toHaveBeenCalledOnce();
      expect(saved.at(-1)).toMatchObject({ progress: "2/3 0/0B", result: { items: [{ ...a, state: "success" }, b, c] } });
      return;
    }
    mocks.claim.mockResolvedValue({ ...job, attempts: 3, result: saved[0]!.result });
    await runFileOperationWorkerOnce();
    expect(mocks.transfer.mock.calls.map(([input]) => input.fileEntryId)).toEqual(["a", "a", "c"]);
    expect(mocks.transfer.mock.calls.at(-1)![0].resume).toEqual({
      root: c.path, since: new Date(since), moveBinding: "tree", arrived: true, deleteBatchId: "batch",
    });
    expect(saved.at(-1)?.progress).toBe("3/3 0/0B");
    expect(mocks.complete.mock.calls[0]![2].items).toMatchObject([{ ...a, state: "success" }, b, { ...c, state: "success" }]);
  });
  it("stops the batch if the item result can no longer be saved by this attempt", async () => {
    mocks.checkpoint.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await runFileOperationWorkerOnce();
    expect(mocks.copy).toHaveBeenCalledOnce();
    for (const [{ where }] of mocks.checkpoint.mock.calls) {
      expect(where).toMatchObject({ id: "job", attempts: 2, status: "RUNNING", workerId: expect.any(String), leaseExpiresAt: { gt: expect.any(Date) } });
    }
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
  });
});

it("keeps an uncertain move excluded from normal failed-item retries", async () => {
  const movePayload = { ...payload, action: "move" };
  mocks.claim.mockResolvedValue({ id: "job", payload: movePayload, createdBy: "user", teamId: "original-team" });
  mocks.latest.mockResolvedValue({ status: "RUNNING", payload: movePayload });
  mocks.move.mockRejectedValueOnce(new FileOperationUncertainError("inspect both paths")).mockResolvedValueOnce({success:"ok"});
  await runFileOperationWorkerOnce();
  expect(mocks.checkpoint.mock.calls.at(-1)?.[0].data.result.items).toEqual([
    expect.objectContaining({id:"a",state:"running",error:"inspect both paths"}),
    expect.objectContaining({id:"b",state:"success"}),
  ]);
  expect(mocks.fail).toHaveBeenCalled();
  expect(mocks.complete).not.toHaveBeenCalled();
});

it("keeps a replacement that retained the source out of automatic retries", async () => {
  const movePayload = { ...payload, action: "move", policy: "overwrite", fileEntryIds: ["a"] };
  mocks.claim.mockResolvedValue({ id: "job", attempts: 1, payload: movePayload, createdBy: "user", teamId: "original-team" });
  mocks.move.mockResolvedValueOnce({ needsReconcile: true, error: "source retained" });
  await runFileOperationWorkerOnce();
  expect(mocks.checkpoint.mock.calls.at(-1)?.[0].data.result.items).toEqual([
    expect.objectContaining({ id: "a", state: "running", error: "source retained" }),
  ]);
  expect(mocks.fail).toHaveBeenCalledOnce();
});

describe("several jobs and a busy path (S3-P2-2)", () => {
  const single = { ...payload, fileEntryIds: ["a"] };
  it("runs up to three jobs side by side and leaves a fourth for the next tick", async () => {
    // One job at a time meant a long copy on one node held up every queued operation on every other node.
    const finish: Array<() => void> = [];
    mocks.claim.mockImplementation(async () => ({ id: `job-${mocks.claim.mock.calls.length}`, payload: single, createdBy: "user", teamId: "original-team" }));
    mocks.latest.mockResolvedValue({ status: "RUNNING", payload: single });
    mocks.copy.mockImplementation(() => new Promise((resolve) => finish.push(() => resolve({ path: "destination/a", skipped: false }))));
    // Ticks claim one job at a time; admitted jobs then run side by side.
    const runs: Array<Promise<boolean>> = [];
    for (let place = 1; place <= 3; place++) {
      runs.push(runFileOperationWorkerOnce());
      await vi.waitFor(() => expect(mocks.copy).toHaveBeenCalledTimes(place));
    }
    expect(FILE_OPERATION_CONCURRENCY).toBe(3);
    // The fourth tick found every place taken and claimed nothing.
    expect(await runFileOperationWorkerOnce()).toBe(false);
    expect(mocks.claim).toHaveBeenCalledTimes(3);
    for (const done of finish) done();
    await Promise.all(runs);
    expect(mocks.complete).toHaveBeenCalledTimes(3);
    // A place is free again.
    mocks.copy.mockResolvedValue({ path: "destination/a", skipped: false });
    await runFileOperationWorkerOnce();
    expect(mocks.claim).toHaveBeenCalledTimes(4);
  });
  it("waits for another operation on the same paths instead of failing the item", async () => {
    vi.useFakeTimers();
    try {
      mocks.claim.mockResolvedValue({ id: "job", payload: single, createdBy: "user", teamId: "original-team" });
      mocks.latest.mockResolvedValue({ status: "RUNNING", payload: single });
      mocks.copy
        .mockRejectedValueOnce(new FileOperationBusyError("Another operation is active on this storage node"))
        .mockResolvedValue({ path: "destination/a", skipped: false });
      const run = runFileOperationWorkerOnce();
      await vi.advanceTimersByTimeAsync(2_100);
      await run;
      expect(mocks.copy).toHaveBeenCalledTimes(2);
      // A queued job waits longer for the lock than a person in front of a dialog does.
      expect(mocks.copy.mock.calls[0]![0].lockWaitMs).toBe(30_000);
      settledWith(mocks.complete)("job", expect.any(String), { items: [expect.objectContaining({ id: "a", state: "success" })] });
      expect(mocks.fail).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("stops waiting for a busy path when the job is cancelled", async () => {
    vi.useFakeTimers();
    try {
      mocks.claim.mockResolvedValue({ id: "job", payload: single, createdBy: "user", teamId: "original-team" });
      mocks.latest
        .mockResolvedValueOnce({ status: "RUNNING", payload: single })
        .mockResolvedValue({ status: "RUNNING", payload: { ...single, cancelRequested: true } });
      mocks.copy.mockRejectedValue(new FileOperationBusyError("busy"));
      const run = runFileOperationWorkerOnce();
      await vi.advanceTimersByTimeAsync(2_100);
      await run;
      expect(mocks.copy).toHaveBeenCalledTimes(1);
      expect(mocks.checkpoint.mock.calls.at(-1)?.[0].data.result.items).toEqual([expect.objectContaining({ id: "a", state: "error", error: "busy" })]);
      expect(mocks.cancel).toHaveBeenCalledOnce();
      expect(mocks.fail).not.toHaveBeenCalled();
      expect(mocks.complete).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("rechecks the owner's permissions before retrying a busy item", async () => {
    vi.useFakeTimers();
    try {
      mocks.claim.mockResolvedValue({ id: "job", attempts: 1, payload: single, createdBy: "user", teamId: "original-team" });
      mocks.permission.mockReturnValueOnce(true).mockReturnValue(false);
      mocks.copy.mockRejectedValueOnce(new FileOperationBusyError("busy"));
      const run = runFileOperationWorkerOnce();
      await vi.advanceTimersByTimeAsync(2_100);
      await run;
      expect(mocks.copy).toHaveBeenCalledOnce();
      expect(mocks.user).toHaveBeenCalledTimes(2);
      expect(mocks.checkpoint.mock.calls.at(-1)?.[0].data.result.items[0].state).toBe("error");
      expect(mocks.fail).toHaveBeenCalledOnce();
      expect(mocks.complete).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not retry a busy item when the claim disappears during the wait", async () => {
    vi.useFakeTimers();
    try {
      mocks.latest.mockResolvedValueOnce({ payload: single }).mockResolvedValueOnce(null);
      mocks.copy.mockRejectedValueOnce(new FileOperationBusyError("busy"));
      const run = runFileOperationWorkerOnce();
      await vi.advanceTimersByTimeAsync(2_100);
      await run;
      expect(mocks.copy).toHaveBeenCalledOnce();
      expect(mocks.checkpoint).toHaveBeenCalledOnce();
      expect(mocks.fail).not.toHaveBeenCalled();
      expect(mocks.complete).not.toHaveBeenCalled();
      expect(mocks.cancel).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("moves with the chosen conflict policy and records what was skipped (S3-P2-8)", async () => {
    const movePayload = { ...payload, action: "move", policy: "skip" };
    mocks.claim.mockResolvedValue({ id: "job", payload: movePayload, createdBy: "user", teamId: "original-team" });
    mocks.latest.mockResolvedValue({ status: "RUNNING", payload: movePayload });
    mocks.move.mockResolvedValueOnce({ skipped: true, success: "skipped" }).mockResolvedValueOnce({ success: "ok" });
    await runFileOperationWorkerOnce();
    const form = mocks.move.mock.calls[0]![1];
    expect(form).toEqual({ fileEntryId: "a", targetDir: "destination", conflictPolicy: "skip" });
    settledWith(mocks.complete)("job", expect.any(String), {
      items: [expect.objectContaining({ id: "a", state: "skipped" }), expect.objectContaining({ id: "b", state: "success" })],
    });
  });
});
