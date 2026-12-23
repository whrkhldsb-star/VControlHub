/**
 * 系统配置导入 API
 * POST /api/system/import → 预览或执行导入
 *
 * Body: { file: ExportFile, options: ImportOptions }
 * Returns: { preview: ImportPreview } (dryRun) | { result: ImportResult }
 */


import { withApiRoute } from "@/lib/auth/api-guard";
import { AuthError, ForbiddenError } from "@/lib/errors";
import { assertImportOverrideAccess } from "@/lib/system/import-actor";
import { auditUserAction } from "@/lib/auth/audit-log";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { CONFIG_IMPORT_MAX_BODY_BYTES, exportFileSchema, importOptionsSchema } from "@/lib/system/config-schema";
import { previewImport, executeImport } from "@/lib/system/import-service";
import { describeImportIssues } from "@/lib/system/import-issue-text";
import { safeImportFailureReason } from "@/lib/system/import-failure";
import { assertPlatformAdminForConfigImport } from "@/lib/system/platform-admin";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

const importBodySchema = importOptionsSchema.extend({
  file: exportFileSchema,
});

const failureStages = new Set(["validation", "transaction", ...Object.keys(exportFileSchema.shape.tables.shape)]);
const failureCodes = new Set([...failureStages].map((stage) => "IMPORT_FAILED." + stage));

/**
 * A refused import, as the page shows it: a code it translates, the step that failed and — only for a typed
 * application error — the reason. Raw database errors never leave the server.
 */
function importFailureResponse(code: "IMPORT_PREVIEW_FAILED" | "IMPORT_FAILED", stage: string, error: unknown) {
  const reason = safeImportFailureReason(error);
  return jsonResponse({ error: code, failure: { stage, ...(reason ? { reason } : {}) } }, { status: 400 });
}

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "user:manage",
      optionalTokenPermissions: ["ai:ops:manage"],
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: importBodySchema,
      maxBodyBytes: CONFIG_IMPORT_MAX_BODY_BYTES,
    },
    async ({ session, body }) => {
      // `user:manage` opens the settings tab, but an import writes the global
      // RBAC catalog and trusts each row's teamId — that needs the platform
      // admin role, matching the bar the export side already enforces.
      assertPlatformAdminForConfigImport(session);
      const { file, ...options } = body;

      if (options.dryRun) {
        // 预览模式：不写入
        let preview: Awaited<ReturnType<typeof previewImport>>;
        try {
          preview = await previewImport(file, options);
        } catch (error) {
          if (error instanceof AuthError || error instanceof ForbiddenError) throw error;
          return importFailureResponse("IMPORT_PREVIEW_FAILED", "preview", error);
        }
        await auditUserAction(session.userId, "system.import.preview", {
          totalRecords: preview.totalRecords,
          schemaVersion: file.schemaVersion,
        }, undefined, null);
        return jsonResponse({ preview: preview.issues ? { ...preview, issues: describeImportIssues(preview.issues, file.tables) } : preview });
      }

      await assertImportOverrideAccess(session, file, options);

      // 实际导入. The verified session goes in with it: the executor proves the
      // administrator again inside every transaction attempt before any row is
      // written, and a demoted, disabled or signed-out actor is answered as such.
      let outcome: Awaited<ReturnType<typeof executeImport>>;
      try {
        outcome = await executeImport(file, options, session);
      } catch (error) {
        if (error instanceof AuthError || error instanceof ForbiddenError) throw error;
        return importFailureResponse("IMPORT_FAILED", "transaction", error);
      }
      const failure = outcome.failure
        ? { ...outcome.failure, stage: failureStages.has(outcome.failure.stage) ? outcome.failure.stage : "transaction" }
        : undefined;
      const result = {
        ...outcome,
        errors: outcome.errors.map((code) => failureCodes.has(code) ? code : "IMPORT_FAILED.transaction"),
        ...(failure ? { failure } : {}),
      };
      await auditUserAction(session.userId, "system.import", {
        created: result.created,
        updated: result.updated,
        skipped: result.skipped,
        errorCount: result.errors.length,
        overwriteExisting: options.overwriteExisting === true,
        ...(failure ? { failedStage: failure.stage } : {}),
      }, result.rolledBack || result.errors.length > 0 ? "WARNING" : undefined, null);

      if (result.rolledBack) {
        return jsonResponse(
          { result, error: "IMPORT_ROLLED_BACK", ...(failure ? { failure } : {}) },
          { status: 400 },
        );
      }
      if (result.errors.length > 0) {
        return jsonResponse(
          { result, error: "IMPORT_PARTIAL_FAILURE" },
          { status: 207 },
        );
      }

      return jsonResponse({ result });
    },
  );
}
