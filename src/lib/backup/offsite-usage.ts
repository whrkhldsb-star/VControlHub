import { rawServerScope, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { offsiteDestination } from "@/lib/offsite";
import { PLATFORM_RECEIPT_PREFIX } from "@/lib/settings/internal-keys";
import type { OffsiteConfig } from "@/lib/settings/offsite-schema";
import { backupRecordScope } from "./policy-summary";
import { platformOffsiteDestination } from "./service-types";

const dayMs = 86_400_000;

type Usage = {
  copies: number;
  bytes: string;
  sampleDays: number;
  projectedBytes: string | null;
};

/** Recorded copies only. Never walk a shared bucket to estimate another customer's usage. */
export async function offsiteUsage(session: TeamSession, config: OffsiteConfig, now = new Date()) {
  // Compare complete UTC days, including quiet ones. Start at the first observed upload.
  const today = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - Math.min(config.retentionDays, 30) * dayMs).toISOString().slice(0, 10);
  const [usage] = await prisma.$queryRaw<Usage[]>`
    WITH receipts AS MATERIALIZED (
      SELECT key, value::jsonb AS receipt FROM settings WHERE starts_with(key, ${PLATFORM_RECEIPT_PREFIX})
    ), copies AS (
      SELECT "offsiteSize" AS size, "offsiteUploadedAt" AS uploaded FROM backup_records
        JOIN receipts r ON r.key = ${PLATFORM_RECEIPT_PREFIX} || backup_records.id
      WHERE (${backupRecordScope(session).sql}) AND starts_with("offsiteKey", ${config.pathPrefix})
        AND r.receipt->>'destination' = ${platformOffsiteDestination(config)} AND r.receipt->>'key' = "offsiteKey"
      UNION ALL
      SELECT v."offsiteSize", v."offsiteUploadedAt" FROM vps_backup_records v JOIN servers s ON s.id = v."serverId"
      WHERE (${rawServerScope(session, "canRead")}) AND starts_with(v."offsiteKey", ${config.pathPrefix})
        AND v."offsiteDestination" = ${offsiteDestination(config)}
    ), daily AS (
      SELECT uploaded::date AS day, count(*) AS copies, sum(size::numeric) AS bytes FROM copies
      WHERE size ~ '^[0-9]+$' AND uploaded IS NOT NULL GROUP BY day
    ), sample AS (
      SELECT count(*) AS upload_days, ${today}::date - min(day) AS days, sum(bytes) AS bytes
      FROM daily WHERE day >= ${from}::date AND day < ${today}::date
    )
    SELECT coalesce(sum(daily.copies), 0)::int AS copies, coalesce(sum(daily.bytes), 0)::text AS bytes,
      coalesce(sample.days, 0) AS "sampleDays",
      CASE WHEN sample.upload_days >= 2 THEN round(sample.bytes * ${config.retentionDays} / sample.days)::text END AS "projectedBytes"
    FROM sample LEFT JOIN daily ON TRUE GROUP BY sample.days, sample.upload_days, sample.bytes
  `;
  return usage!;
}
