/**
 * TR-042: 系统配置导出 API
 * GET /api/system/export → 下载 .vch.json
 *
 * Query:
 * - mode=standard|full  (full requires platform admin)
 * - scope=team|global   (default team; global requires platform admin)
 */
import { CONFIG_MAX_FILE_BYTES } from "@/lib/system/config-format";
import { t } from "@/lib/i18n/service-translations";
import { NextResponse } from "next/server";

import { withApiRoute } from "@/lib/http/api-guard";
import { auditUserAction } from "@/lib/audit/service";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import {
  buildExportFile,
  ExportTooLargeError,
  getExportSummary,
  type ExportMode,
  type ExportScope,
} from "@/lib/system/export-service";
import { ForbiddenError, ValidationError } from "@/lib/errors";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "user:manage", rateLimit: GENERAL_WRITE_LIMIT },
    async ({ session }) => {
      const url = new URL(request.url);
      const sourceDomain = url.host || "unknown";
      const mode = (url.searchParams.get("mode") === "full" ? "full" : "standard") as ExportMode;
      const scopeParam = url.searchParams.get("scope");
      const scope = (scopeParam === "global" ? "global" : "team") as ExportScope;

      try {
        const file = await buildExportFile({
          sourceDomain,
          mode,
          scope,
          teamId: session.currentTeamId,
          session,
        });
        const json = JSON.stringify(file, null, 2);
        if (Buffer.byteLength(json, "utf8") > CONFIG_MAX_FILE_BYTES) {
          return NextResponse.json({ error: t("systemConfig.import.fileTooLarge", { limit: `${CONFIG_MAX_FILE_BYTES} B` }) }, { status: 413 });
        }
        const summary = getExportSummary(file);

        await auditUserAction(
          session.userId,
          "system.export",
          {
            sourceDomain,
            exportMode: file.exportMode ?? mode,
            exportScope: file.exportScope ?? scope,
            exportTeamId: file.exportTeamId ?? null,
            recordCounts: summary,
          },
          undefined,
          file.exportTeamId ?? null,
        );

        const timestamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
        const scopeTag = file.exportScope === "global" ? "global" : "team";
        const filename = `vch-config-${scopeTag}-${timestamp}.json`;

        return new NextResponse(json, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="${filename}"`,
            "Cache-Control": "private, no-store",
          },
        });
      } catch (error) {
        if (error instanceof ExportTooLargeError) {
          return NextResponse.json(
            { error: t("systemConfig.import.fileTooLarge", { limit: `${CONFIG_MAX_FILE_BYTES} B` }) },
            { status: 413 },
          );
        }
        if (error instanceof ForbiddenError) {
          return NextResponse.json({ error: error.message }, { status: 403 });
        }
        if (error instanceof ValidationError) {
          return NextResponse.json({ error: error.message }, { status: 400 });
        }
        throw error;
      }
    },
  );
}
