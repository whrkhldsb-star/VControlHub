import { after } from "next/server";
import { auditUserAction } from "@/lib/auth/audit-log";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { getSyncJob, assertExistingSyncJobReach } from "@/lib/sync/service-crud";
import { claimSyncJob, previewSyncRun, recordRefusedSyncStart } from "@/lib/sync/service-runtime";
import { effectiveDeleteOrphans } from "@/lib/sync/bidirectional";
import { SyncEndpointError } from "@/lib/sync/endpoint-failure";
import { jsonResponse } from "@/lib/http/json-response";
import { mirrorConfirmation, readConfirmation } from "@/lib/operations/confirmation";

export const dynamic = "force-dynamic";

/** How long the request waits for a run's checks: a refusal found by then is the answer, a slower one shows on the job. */
const PREPARATION_WAIT_MS = 25_000;

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const locale = await getServerLocale();
  return withApiRoute(request, {
    permission: "storage:write", optionalTokenPermissions: ["storage:read", "server:ssh", "storage:delete", "storage:manage-node"],
    rateLimit: GENERAL_WRITE_LIMIT, errorMessage: t("api.syncJobRunFailed", locale),
  }, async ({ session }) => {
    const job = await getSyncJob(id, session, true);
    if (!job) throw new NotFoundError(t("api.syncJobNotFound", locale));
    await assertExistingSyncJobReach(job, session);
    const query = new URL(request.url).searchParams;
    // "Preview" rehearses any one-way job; "Sync now" on a job that deletes first inspects what it would delete.
    if (query.get("preview") === "1" && query.get("rehearse") === "1") {
      return jsonResponse(await previewSyncRun(id, session, job.updatedAt, { preview: true }));
    }
    if (query.get("preview") === "1") {
      const startedAt = new Date();
      try {
        return jsonResponse(await previewSyncRun(id, session, job.updatedAt));
      } catch (error) {
        // The person asked to run it: a server that refuses the inspection failed the start, and the job shows it.
        if (error instanceof SyncEndpointError) await recordRefusedSyncStart(id, error, startedAt);
        throw error;
      }
    }
    let mirrorConsent;
    if (effectiveDeleteOrphans(job.syncType, job.deleteOrphans)) {
      const { revision, acknowledged } = readConfirmation(mirrorConfirmation, request.headers);
      if (!/^[a-f0-9]{64}$/.test(revision)) throw new ConflictError(t("filesPage.syncJobs.previewChanged", locale));
      // The run compares the plan it finds with this one before it deletes anything.
      mirrorConsent = { revision, highLoss: acknowledged };
    }
    // Claimed first: from here every tab and the schedule see the job running, and a second start is refused.
    const run = await claimSyncJob(id, { actor: session, ...(mirrorConsent && { mirrorConsent }), expectedOccurrence: { updatedAt: job.updatedAt, schedule: job.schedule, lastSyncAt: job.lastSyncAt } });
    // The RUNNING log is committed before acknowledgement. After a process loss
    // the same lease is finalized by reclaimStaleRunningSyncJobs.
    const execution = run.execute();
    after(async () => {
      const result = await execution;
      await auditUserAction(session.userId, "sync_job.run", { jobId: id, runId: run.runId, syncType: job.syncType,
        status: result.status, lastSyncResult: result.lastSyncResult, ok: result.ok }, undefined, session.currentTeamId);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const early = await Promise.race([
      execution,
      run.started.then(() => null),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), PREPARATION_WAIT_MS); }),
    ]).finally(() => clearTimeout(timer));
    // A run that failed its checks is recorded as failed; the person who started it gets the reason at once.
    if (early?.status === "ERROR" && early.failure !== undefined) throw early.failure;
    return jsonResponse({ success: true, jobId: id, runId: run.runId, job: {
      id, status: "RUNNING", lastSyncAt: job.lastSyncAt?.toISOString() ?? null, lastSyncResult: job.lastSyncResult, cancelRequestedAt: null, syncType: job.syncType,
    } }, { status: 202 });
  });
}
