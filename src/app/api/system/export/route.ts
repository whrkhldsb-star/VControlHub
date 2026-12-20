/**
 * 系统配置导出 API
 * GET  /api/system/export → 下载 .vch.json（标准模式，不含密钥）
 * POST /api/system/export → 完整模式（含密钥），需要再次输入当前密码
 *
 * Query (GET):
 * - scope=team|global   (default team; global requires platform admin)
 * - mode=full is refused: a secret-bearing export takes a fresh password, which a link cannot carry.
 *
 * Body (POST): { mode: "full", scope, currentPassword }
 */
import { CONFIG_MAX_FILE_BYTES } from "@/lib/system/config-format";
import { stringifyWithBigInt } from "@/lib/format/bigint-json";
import { NextResponse } from "next/server";
import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { requestLocale } from "@/lib/settings/request-locale";
import { auditUserAction } from "@/lib/auth/audit-log";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { formatBytes } from "@/lib/format/bytes";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import type { Locale } from "@/lib/i18n/core";
import { t } from "@/lib/i18n/translations";
import {
  buildExportFile,
  ExportTooLargeError,
  getExportSummary,
  type ExportMode,
  type ExportScope,
} from "@/lib/system/export-service";
import { verifyExportStepUp } from "@/lib/system/export-step-up";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

/** A password prompt: bound the guesses an open session can make here (the challenge budget bounds them too). */
const STEP_UP_LIMIT = { maxRequests: 10, windowMs: 15 * 60 * 1000 };

const fullExportBodySchema = z.object({
  mode: z.literal("full"),
  scope: z.enum(["team", "global"]).default("team"),
  currentPassword: z.string().min(1).max(128),
}).strict();

/** Too large to import again: said with the limit in megabytes, not as the import's message with raw bytes. */
function tooLargeResponse(locale: Locale) {
  return jsonResponse({ error: t("systemConfig.export.tooLarge", locale, { limit: formatBytes(CONFIG_MAX_FILE_BYTES) }) }, { status: 413 });
}

async function exportResponse(input: { request: Request; session: SessionPayload; mode: ExportMode; scope: ExportScope; locale: Locale }) {
  const { request, session, mode, scope, locale } = input;
  const url = new URL(request.url);
  const sourceDomain = url.host || "unknown";
  try {
    const file = await buildExportFile({
      sourceDomain,
      mode,
      scope,
      teamId: session.currentTeamId,
      session,
    });
    const json = stringifyWithBigInt(file, 2);
    if (Buffer.byteLength(json, "utf8") > CONFIG_MAX_FILE_BYTES) return tooLargeResponse(locale);
    const summary = getExportSummary(file);
    const appliedMode = file.exportMode ?? mode;

    // A full export hands out every secret of the platform: its own action, critical and counted as high-risk.
    await auditUserAction(
      session.userId,
      appliedMode === "full" ? "system.export.full" : "system.export",
      {
        sourceDomain,
        exportMode: appliedMode,
        exportScope: file.exportScope ?? scope,
        exportTeamId: file.exportTeamId ?? null,
        recordCounts: summary,
      },
      appliedMode === "full" ? "CRITICAL" : undefined,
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
    if (error instanceof ExportTooLargeError) return tooLargeResponse(locale);
    if (error instanceof ForbiddenError) {
      return jsonResponse({ error: error.message }, { status: 403 });
    }
    if (error instanceof ValidationError) {
      return jsonResponse({ error: error.message }, { status: 400 });
    }
    throw error;
  }
}

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { permission: "user:manage", rateLimit: GENERAL_WRITE_LIMIT },
    async ({ session }) => {
      const url = new URL(request.url);
      const locale = await requestLocale(request);
      if (url.searchParams.get("mode") === "full") {
        return jsonResponse(
          { error: t("systemConfig.export.fullNeedsStepUp", locale) },
          { status: 405, headers: { Allow: "POST" } },
        );
      }
      const scope = (url.searchParams.get("scope") === "global" ? "global" : "team") as ExportScope;
      return exportResponse({ request, session, mode: "standard", scope, locale });
    },
  );
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    { permission: "user:manage", rateLimit: STEP_UP_LIMIT, bodySchema: fullExportBodySchema },
    async ({ session, body }) => {
      const locale = await requestLocale(request);
      // Refused before the password is looked at: only a platform administrator takes secrets out.
      if (!isGlobalTeamManager(session)) {
        return jsonResponse({ error: t("backend.system.fullExportWithSecretsRequiresPlatformAdmin", locale) }, { status: 403 });
      }
      // A refused confirmation is recorded too: a signed-in browser asking for every secret of the platform
      // with a password that is not the account's is what an administrator wants to hear about. It is filed
      // under the export's own action, marked as denied, so it shows next to the exports that went through.
      const stepUpDenied = (reason: "password_incorrect" | "refused") => auditUserAction(
        session.userId,
        "system.export.full",
        { outcome: "step_up_denied", reason, exportMode: body.mode, exportScope: body.scope, sourceDomain: new URL(request.url).host || "unknown" },
        "WARNING",
        session.currentTeamId ?? null,
      );
      let confirmed: boolean;
      try {
        confirmed = await verifyExportStepUp(session, body.currentPassword);
      } catch (error) {
        // A stale session, or the account's challenge budget used up by earlier wrong passwords.
        await stepUpDenied("refused");
        throw error;
      }
      if (!confirmed) {
        await stepUpDenied("password_incorrect");
        return jsonResponse({ error: t("systemConfig.export.passwordIncorrect", locale) }, { status: 403 });
      }
      return exportResponse({ request, session, mode: body.mode, scope: body.scope, locale });
    },
  );
}
