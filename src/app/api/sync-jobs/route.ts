import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET  /api/sync-jobs — list team-scoped sync jobs
 * POST /api/sync-jobs — create (MIRROR | BACKUP | INCREMENTAL | BIDIRECTIONAL)
 */
import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import { serializeSyncJob } from "@/lib/sync/serialize-job";
import { parseSearchParams } from "@/lib/http/parse-search-params";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_READ_LIMIT, GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { createSyncJob, listSyncJobs } from "@/lib/sync/service-crud";
import { effectiveDeleteOrphans } from "@/lib/sync/bidirectional";
import { isValidSyncSchedule, normalizeSyncSchedule } from "@/lib/sync/schedule";
import { ValidationError } from "@/lib/errors";
import { syncEndpointPathSchema } from "@/lib/sync/path-schema";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  sourceServerId: z.string().trim().min(1),
  sourcePath: syncEndpointPathSchema,
  targetServerId: z.string().trim().min(1),
  targetPath: syncEndpointPathSchema,
  syncType: z
    .enum(["MIRROR", "BACKUP", "INCREMENTAL", "BIDIRECTIONAL"])
    .optional()
    .default("MIRROR"),
  schedule: z.string().trim().max(80).optional().nullable(),
  deleteOrphans: z.boolean().optional().default(false),
  compress: z.boolean().optional().default(false),
});

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "storage:read",
      optionalTokenPermissions: ["server:read", "server:ssh", "storage:manage-node"],
      rateLimit: GENERAL_READ_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.list.sync.jobs.293dd5ca"),
    },
    async ({ session }) => {
      const page = parseSearchParams(request, z.object({ cursor: z.string().min(1).max(200).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }));
      const { jobs, nextCursor } = await listSyncJobs(session, page);
      return jsonResponse({ jobs: jobs.map(job => serializeSyncJob(job, session)), nextCursor });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      optionalTokenPermissions: ["storage:read", "server:read", "server:ssh", "storage:delete", "storage:manage-node"],
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: createSchema,
      errorMessage: apiCopy("apiCopy.failed.to.create.sync.job.87fb8a7f"),
    },
    async ({ session, body }) => {
      if (body.schedule != null && body.schedule !== "" && !isValidSyncSchedule(body.schedule)) {
        throw new ValidationError(apiCopy("apiCopy.invalid.schedule.use.manual.every.15m.1h.6h.24h.or.5.field.cron.2a660f19"));
      }
      const job = await createSyncJob({
        name: body.name,
        sourceServerId: body.sourceServerId,
        sourcePath: body.sourcePath,
        targetServerId: body.targetServerId,
        targetPath: body.targetPath,
        syncType: body.syncType,
        schedule: normalizeSyncSchedule(body.schedule) ?? undefined,
        deleteOrphans: effectiveDeleteOrphans(body.syncType, body.deleteOrphans),
        compress: body.compress,
        createdBy: session.userId,
        session,
      });
      await auditUserAction(session.userId, "sync_job.create", {
        jobId: job.id,
        syncType: job.syncType,
        sourceServerId: job.sourceServerId,
        targetServerId: job.targetServerId,
      }, undefined, job.teamId ?? session.currentTeamId);
      return jsonResponse({ job: serializeSyncJob(job, session) }, { status: 201 });
    },
  );
}
