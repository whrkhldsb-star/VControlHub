import { apiCopy } from "@/lib/i18n/api-copy";
import { syncEndpointPathSchema } from "@/lib/sync/path-schema";
import { serializeSyncJob } from "@/lib/sync/serialize-job";
/**
 * PATCH  /api/sync-jobs/[id] — update schedule / name / paths / compress / deleteOrphans,
 *                              or stop the job's run with { action: "cancel" }
 * DELETE /api/sync-jobs/[id] — delete team-scoped sync job
 */
import { NextResponse } from "next/server";
import { z } from "zod";

import { auditUserAction } from "@/lib/audit/service";
import { ValidationError } from "@/lib/errors";
import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { isValidSyncSchedule, normalizeSyncSchedule } from "@/lib/sync/schedule";
import { deleteSyncJob, updateSyncJob } from "@/lib/sync/service-crud";
import { requestSyncJobCancel } from "@/lib/sync/service-runtime";

export const dynamic = "force-dynamic";

const patchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  sourcePath: syncEndpointPathSchema.optional(),
  targetPath: syncEndpointPathSchema.optional(),
  schedule: z.string().trim().max(80).nullable().optional(),
  compress: z.boolean().optional(),
  // A one-way mirror only: the service refuses it for a two-way job and for a system directory.
  deleteOrphans: z.boolean().optional(),
  /** Stop the run in progress (S3-P2-9). Sent on its own. */
  action: z.literal("cancel").optional(),
});

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      optionalTokenPermissions: ["storage:read", "server:read", "server:ssh", "storage:delete", "storage:manage-node"],
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: patchSchema,
      errorMessage: apiCopy("apiCopy.failed.to.update.sync.job.bf8ef139"),
    },
    async ({ session, body }) => {
      if (body.action === "cancel") {
        const cancelled = await requestSyncJobCancel(id, session);
        await auditUserAction(session.userId, "sync_job.update", {
          jobId: id,
          runId: cancelled.runId,
          cancelRequested: true,
        }, undefined, session.currentTeamId);
        return NextResponse.json({ success: true, cancelRequested: true, jobId: id });
      }
      if (body.schedule !== undefined && !isValidSyncSchedule(body.schedule)) {
        throw new ValidationError(
          apiCopy("apiCopy.invalid.schedule.use.manual.every.15m.1h.6h.24h.or.5.field.cron.2a660f19"),
        );
      }
      const job = await updateSyncJob(
        id,
        {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.sourcePath !== undefined ? { sourcePath: body.sourcePath } : {}),
          ...(body.targetPath !== undefined ? { targetPath: body.targetPath } : {}),
          ...(body.schedule !== undefined
            ? { schedule: normalizeSyncSchedule(body.schedule) }
            : {}),
          ...(body.compress !== undefined ? { compress: body.compress } : {}),
          ...(body.deleteOrphans !== undefined ? { deleteOrphans: body.deleteOrphans } : {}),
        },
        session,
      );
      await auditUserAction(session.userId, "sync_job.update", {
        jobId: id,
        schedule: body.schedule ?? null,
      }, undefined, session.currentTeamId);
      return NextResponse.json({ success: true, job: serializeSyncJob(job, session) });
    },
  );
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      optionalTokenPermissions: ["storage:read", "server:ssh", "storage:delete", "storage:manage-node"],
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.delete.sync.job.5c1dd345"),
    },
    async ({ session }) => {
      await deleteSyncJob(id, session);
      await auditUserAction(session.userId, "sync_job.delete", {
        jobId: id,
      }, undefined, session.currentTeamId);
      return NextResponse.json({ success: true });
    },
  );
}
