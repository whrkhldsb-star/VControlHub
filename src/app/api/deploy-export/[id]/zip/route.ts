import { NextResponse } from "next/server";
import { z } from "zod";

import { auditUserAction } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { withApiRoute } from "@/lib/auth/api-guard";
import { buildContentDisposition } from "@/lib/http/content-disposition";
import { getDeploymentExportArchive } from "@/lib/deploy-export/service";
import { ValidationError } from "@/lib/errors";
import { firstSchemaSentence } from "@/lib/i18n/schema-copy";

export const dynamic = "force-dynamic";

const idSchema = z.string().trim().min(1, "Export id is required");

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return withApiRoute(
    request,
    { permission: "deploy:export" },
    async ({ session }) => {
      const { id } = await params;
      const parsedId = idSchema.safeParse(id);
      if (!parsedId.success) {
        throw new ValidationError(firstSchemaSentence(parsedId.error) ?? "Invalid export id");
      }
      const { exportId, fileCount, zip, fileName } = await getDeploymentExportArchive(parsedId.data, {
        userId: session.userId,
        canManageTeams: sessionHasPermission(session, "team:manage"),
      });
      await auditUserAction(session.userId, "deployment.export.download", {
        exportId,
        fileCount,
        size: zip.length,
      }, undefined, session.currentTeamId);
      return new NextResponse(new Uint8Array(zip), {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-length": String(zip.length),
          "content-disposition": buildContentDisposition("attachment", fileName),
          "cache-control": "no-store",
        },
      });
    },
  );
}
