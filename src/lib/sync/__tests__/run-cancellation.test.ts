import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  acquire: vi.fn(),
  csrfFetch: vi.fn(),
  getSyncJob: vi.fn(),
  reach: vi.fn(),
  syncUpdateMany: vi.fn(),
}));

vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
  acquireAdvisoryLock: mocks.acquire,
}));
vi.mock("@/lib/db", () => ({ prisma: { syncJob: { updateMany: mocks.syncUpdateMany } } }));
vi.mock("@/lib/sync/service-crud", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sync/service-crud")>()),
  getSyncJob: mocks.getSyncJob,
  assertExistingSyncJobReach: mocks.reach,
}));
import { syncResultLabel } from "@/components/storage/sync-result-label";
import { NotFoundError, ValidationError } from "@/lib/errors";
import * as filesPageCopy from "@/lib/i18n/dictionaries/files-page";
import { SYNC_CANCELLED_RESULT, SYNC_CANCEL_REQUESTED, SyncCancelledError } from "@/lib/sync/cancel";
import { filterSyncHistory } from "@/lib/sync/service-crud";
import { requestSyncJobCancel } from "@/lib/sync/service-runtime";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

beforeEach(() => {
  vi.resetAllMocks();
});

describe("S3-P2-9: a running sync can be stopped, and a job edited", () => {
  const session = { userId: "u1", roles: ["operator"], currentTeamId: "team-1" } as never;

  it("keeps only a running job's cancellation marker when its history is hidden", async () => {
    const job = { sourceServerId: "a", targetServerId: "b", sourcePath: "/", targetPath: "/", syncLogs: [] };
    const rows = await filterSyncHistory([
      { ...job, status: "RUNNING", lastSyncResult: SYNC_CANCEL_REQUESTED },
      { ...job, status: "RUNNING", lastSyncResult: "hidden" },
      { ...job, status: "FAILED", lastSyncResult: SYNC_CANCEL_REQUESTED },
    ]);
    expect(rows.map(row => row.lastSyncResult)).toEqual([SYNC_CANCEL_REQUESTED, null, null]);
  });

  it("marks the run so that its runner stops it, wherever that runner is", async () => {
    mocks.getSyncJob.mockResolvedValue({ id: "job-1", status: "RUNNING", activeRunId: "run-1~endpoints" });
    mocks.syncUpdateMany.mockResolvedValue({ count: 1 });

    expect(await requestSyncJobCancel("job-1", session)).toEqual({ id: "job-1", runId: "run-1~endpoints" });

    // With the rights running the job takes.
    expect(mocks.getSyncJob).toHaveBeenCalledWith("job-1", session, true);
    expect(mocks.reach).toHaveBeenCalledWith(expect.objectContaining({ id: "job-1" }), session);
    // Only that run: a job that finished and started again meanwhile is not stopped by an old click.
    expect(mocks.syncUpdateMany).toHaveBeenCalledWith({
      where: { id: "job-1", status: "RUNNING", activeRunId: "run-1~endpoints" },
      data: { lastSyncResult: SYNC_CANCEL_REQUESTED },
    });
  });

  it("refuses when there is nothing to stop, and for a job the caller may not run", async () => {
    mocks.getSyncJob.mockResolvedValueOnce(null);
    await expect(requestSyncJobCancel("job-1", session)).rejects.toBeInstanceOf(NotFoundError);

    for (const job of [
      { id: "job-1", status: "IDLE", activeRunId: null },
      { id: "job-1", status: "ERROR", activeRunId: null },
      // Past the transfer: only removing what the run left on the servers.
      { id: "job-1", status: "RUNNING", activeRunId: "cleanup:run-1~endpoints" },
    ]) {
      mocks.getSyncJob.mockResolvedValueOnce(job);
      await expect(requestSyncJobCancel("job-1", session)).rejects.toBeInstanceOf(ValidationError);
    }
    // The run ended between the look and the mark.
    mocks.getSyncJob.mockResolvedValueOnce({ id: "job-1", status: "RUNNING", activeRunId: "run-1" });
    mocks.syncUpdateMany.mockResolvedValueOnce({ count: 0 });
    await expect(requestSyncJobCancel("job-1", session)).rejects.toBeInstanceOf(ValidationError);

    mocks.syncUpdateMany.mockClear();
    mocks.getSyncJob.mockResolvedValueOnce({ id: "job-1", status: "RUNNING", activeRunId: "run-1" });
    mocks.reach.mockRejectedValueOnce(new Error("no access to the target"));
    await expect(requestSyncJobCancel("job-1", session)).rejects.toThrow("no access to the target");
    expect(mocks.syncUpdateMany).not.toHaveBeenCalled();
  });

  it("stops the transfer only, cleans up as after any run, and leaves the job idle", () => {
    const runtime = source("src/lib/sync/service-runtime.ts");
    // The transfer listens to the cancel signal; the clean-up commands in `finally` do not.
    expect(source("src/lib/sync/runtime-transfer.ts")).toContain("signal: input.cancelSignal ? AbortSignal.any([input.signal, input.cancelSignal]) : input.signal,");
    expect(runtime).toContain("if (row?.lastSyncResult === SYNC_CANCEL_REQUESTED) cancel.abort(new SyncCancelledError());");
    expect(runtime).toContain('await finish("IDLE", SYNC_CANCELLED_RESULT, {');
    // A cancelled return leg is a cancelled run, not a "partial" one.
    expect(source("src/lib/sync/runtime-legs.ts")).toContain("if (cancelSignal.aborted) throw revErr;");
    expect(new SyncCancelledError().message).toBe(SYNC_CANCELLED_RESULT);
    // The scheduler does not start a cancelled job over at its next tick.
    expect(source("src/lib/sync/sync-schedule-worker.ts")).toContain('job.status === "ERROR" || job.lastSyncResult === SYNC_CANCELLED_RESULT');
  });

  it("words the two new results, and offers Stop and Edit over the existing PATCH", () => {
    const t = (key: string) => filesPageCopy.zh[key] ?? key;
    expect(syncResultLabel(SYNC_CANCEL_REQUESTED, t)).toBe(filesPageCopy.zh["filesPage.syncJobs.result.cancelRequested"]);
    expect(syncResultLabel(` ${SYNC_CANCELLED_RESULT} `, t)).toBe(filesPageCopy.zh["filesPage.syncJobs.result.cancelled"]);
    expect(syncResultLabel("Success: 3 files, 1 KB, 2s", t)).toBe(t("filesPage.syncJobs.result.oneWay"));

    const route = source("src/app/api/sync-jobs/[id]/route.ts");
    expect(route).toContain('action: z.literal("cancel").optional()');
    expect(route).toContain("deleteOrphans: z.boolean().optional()");
    expect(route).toContain("await requestSyncJobCancel(id, session)");
    const panel = source("src/components/storage/bidirectional-sync-panel.tsx");
    expect(panel).toContain('api.patch(`/api/sync-jobs/${id}`, { action: "cancel" })');
    // Edit sends what changed: name, paths, schedule, compression, and deleting on the target for a mirror.
    for (const field of ["body.name", "body.sourcePath", "body.targetPath", "body.schedule", "body.compress", "body.deleteOrphans"]) expect(panel).toContain(field);
    // Switching deletion on, or moving its target, is confirmed against the target it will act on.
    expect(panel).toContain('setPendingDestructive({ kind: "edit", id: job.id, target: editTarget })');
    // The edit dialog gives way to that confirmation: the two never stack.
    expect(panel).toContain("open={Boolean(editing) && !pendingDestructive}");
  });
});
