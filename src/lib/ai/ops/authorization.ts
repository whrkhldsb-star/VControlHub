import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

/**
 * AI-ops scans collect fleet-health signals GLOBALLY (across every team) and the
 * AiOpsLog model has no teamId, so its logs/summary are inherently cross-tenant.
 * Reading or mutating them is therefore a platform-admin capability.
 *
 * No identity template can grant an `ai:ops:` permission (`CUSTOMER_PERMISSIONS`); this
 * check is defense-in-depth so an account that holds one through an older grant, or a
 * bearer token (no roles), still cannot read cross-customer aggregates. It is the test
 * the platform pages and `assertPlatformAdmin` apply; mutation routes reuse it in
 * addition to their manage/autonomous permission.
 */
export function assertAiOpsPlatformReader(session: SessionPayload | null): void {
  if (!session || !isGlobalTeamManager(session)) {
    throw new ForbiddenError(t("backend.ai.opsRecordsRequirePlatformAdmin"));
  }
}
