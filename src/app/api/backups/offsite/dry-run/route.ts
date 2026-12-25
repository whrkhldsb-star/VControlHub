import { apiCopy } from "@/lib/i18n/api-copy";
/**
 * 异地备份 (S3-compatible) dry-run API。
 *
 * POST — 立即触发一次 dry-run: load config → 校验 → write probe → HEAD → delete,
 *        返 4 种结果:
 *          200 + { ok: true, probeKey, latencyMs, ... }  成功
 *          422 + { ok: false, reason: "offsite_disabled" | "config_invalid", issues? }  配置问题
 *          502 + { error: "s3_error", code, message, status } 远端 / 凭据 / 网络失败
 */

import { withApiRoute } from "@/lib/auth/api-guard";
import { offsiteTestTarget, recordOffsiteTest } from "@/lib/backup/service";
import { offsiteProblem } from "@/lib/backup/offsite-status";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { runOffsiteDryRun } from "@/lib/storage/offsite/dry-run";
import { S3Error } from "@/lib/storage/offsite/s3-client";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "backup:create",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 500,
      errorMessage: apiCopy("apiCopy.dry.run.failed.870d0fd5"),
    },
    async ({ session }) => {
      let target: string | undefined;
      try {
        const result = await runOffsiteDryRun(config => { target = offsiteTestTarget(config); });
        if (result.ok === false) {
          if (target && result.reason === "config_invalid") await recordOffsiteTest(session.userId, target, { kind: "config_invalid" });
          return jsonResponse(result, { status: 422 });
        }
        if (target) await recordOffsiteTest(session.userId, target, { kind: "ok", latencyMs: result.latencyMs });
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof S3Error) {
          if (target) await recordOffsiteTest(session.userId, target, {
            kind: "s3_error", problem: offsiteProblem(`${err.code} ${err.message}`, err.status),
          });
          return jsonResponse(
            {
              error: "s3_error",
              code: err.code,
              message: err.message,
              status: err.status,
            },
            { status: 502 },
          );
        }
        throw err;
      }
    },
  );
}
