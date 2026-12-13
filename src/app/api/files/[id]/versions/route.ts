import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * GET  /api/files/[id]/versions          — list version history
 * POST /api/files/[id]/versions          — create manual snapshot
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { auditUserAction } from "@/lib/auth/audit-log";
import {
  createManualFileVersion,
  listFileVersions,
} from "@/lib/storage/file-versions";
import { createFileVersionBodySchema } from "@/lib/files/schema";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "storage:read",
      errorMessage: apiCopy("apiCopy.failed.to.list.file.versions.37755f85"),
    },
    async ({ session }) => {
      const { id } = await params;
      const versions = await listFileVersions({
        fileEntryId: id,
        session,
      });
      return jsonResponse({ versions });
    },
  );
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    {
      permission: "storage:write",
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: createFileVersionBodySchema,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.create.file.version.aa835e70"),
    },
    async ({ session, body }) => {
      const { id } = await params;
      const version = await createManualFileVersion({
        fileEntryId: id,
        session,
        note: body.note ?? null,
      });
      await auditUserAction(
        session.userId,
        "file.version.create",
        {
          fileEntryId: id,
          versionId: version.id,
          versionNumber: version.versionNumber,
          reason: version.reason,
        },
        "INFO",
        session.currentTeamId,
      );
      return jsonResponse({ version }, { status: 201 });
    },
  );
}
