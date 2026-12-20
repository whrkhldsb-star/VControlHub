import { after } from "next/server";
import { auditUserAction } from "@/lib/auth/audit-log";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { getSyncJob, assertExistingSyncJobReach } from "@/lib/sync/service-crud";
import { claimSyncJob, previewMirrorRun } from "@/lib/sync/service-runtime";
import { effectiveDeleteOrphans } from "@/lib/sync/bidirectional";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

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
    const preview = new URL(request.url).searchParams.get("preview") === "1";
    if (preview) return jsonResponse(await previewMirrorRun(id, session, job.updatedAt));
    let mirrorConsent;
    if (effectiveDeleteOrphans(job.syncType, job.deleteOrphans)) {
      const revision = request.headers.get("x-mirror-revision") ?? "";
      if (!/^[a-f0-9]{64}$/.test(revision)) throw new ConflictError(t("filesPage.syncJobs.previewChanged", locale));
      mirrorConsent = { revision, highLoss: request.headers.get("x-mirror-high-loss") === "1" };
      await previewMirrorRun(id, session, job.updatedAt, mirrorConsent);
    }
    const run = await claimSyncJob(id, { actor: session, ...(mirrorConsent && { mirrorConsent }), expectedOccurrence: { updatedAt: job.updatedAt, schedule: job.schedule, lastSyncAt: job.lastSyncAt } });
    // The RUNNING log is committed before acknowledgement. After a process loss
    // the same lease is finalized by reclaimStaleRunningSyncJobs.
    after(async () => {
      const result = await run.execute();
      await auditUserAction(session.userId, "sync_job.run", { jobId: id, runId: run.runId, syncType: job.syncType,
        status: result.status, lastSyncResult: result.lastSyncResult, ok: result.ok }, undefined, session.currentTeamId);
    });
    return jsonResponse({ success: true, jobId: id, runId: run.runId, job: {
      id, status: "RUNNING", lastSyncAt: job.lastSyncAt?.toISOString() ?? null, lastSyncResult: job.lastSyncResult, cancelRequestedAt: null, syncType: job.syncType,
    } }, { status: 202 });
  });
}
