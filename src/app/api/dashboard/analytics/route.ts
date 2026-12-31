import { APP_TIME_ZONE, shiftAppTimeZoneDay } from "@/lib/datetime/time-zone";
import { jsonResponse } from "@/lib/http/json-response";
/**
 * Dashboard analytics API — chart data for the main dashboard.
 * GET /api/dashboard/analytics?type=servers|downloads|audit|image-bed
 */
import { z } from "zod";

import { withApiRoute } from "@/lib/auth/api-guard";
import { tokenRoutePermissions } from "@/lib/auth/token-route-permissions";
import { requestLocale } from "@/lib/settings/request-locale";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { seesAllCustomers } from "@/lib/auth/team-scope";
import { dailyAuditActivity, hourlyServerUsage } from "@/lib/dashboard/analytics-queries";
import { downloadSummary } from "@/lib/dashboard/download-summary";
import { imageUploadTrend } from "@/lib/monitoring/dashboard";
import { parseSearchParams } from "@/lib/http/parse-search-params";

import { apiError } from "@/lib/http/api-error";
import { CachePresets, withCacheHeaders } from "@/lib/cache";
import { GENERAL_READ_LIMIT } from "@/lib/http/rate-limit-presets";
import { dashboardAnalyticsAccess } from "@/lib/dashboard/analytics-access";
import { t } from "@/lib/i18n/service-translations";

export const dynamic = "force-dynamic";

type AnalyticsDomain = keyof ReturnType<typeof dashboardAnalyticsAccess>;

const DAY_MS = 86_400_000;

export async function GET(request: Request) {
  return withApiRoute(request, {
    requireAuth: true,
    tokenPermissions: tokenRoutePermissions["/api/dashboard/analytics"],
    rateLimit: GENERAL_READ_LIMIT,
    // Guard's default catch path (apiCatch + logging) covers this; the
    // errorMessage keeps the route-specific fallback copy for 5xx bodies.
    errorMessage: t("backend.dashboard.analyticsFetchFailed", await requestLocale(request)),
  }, async ({ session }) => {
    const { type } = parseSearchParams(
      request,
      z.object({
        type: z.string().trim().min(1).default("all"),
      }),
    );

    const readable = dashboardAnalyticsAccess(session);
    if (Object.hasOwn(readable, type) && !readable[type as AnalyticsDomain]) {
      return apiError({ code: "FORBIDDEN", message: t("backend.dashboard.analyticsPermissionDenied"), status: 403 });
    }

    const include = (domain: AnalyticsDomain) => (type === "all" || type === domain) && readable[domain];
    const asOf = new Date();
    const results: Record<string, unknown> = { asOf: asOf.toISOString(), timeZone: APP_TIME_ZONE };

    if (include("servers")) {
      const twentyFourHoursAgo = new Date(asOf.getTime() - DAY_MS);
      results.servers = await hourlyServerUsage(twentyFourHoursAgo, session, asOf);
    }

    // Download task trend (last 7 days)
    if (include("downloads")) {
      const sevenDaysAgo = shiftAppTimeZoneDay(asOf, -6);
      results.downloads = (await downloadSummary(session, sevenDaysAgo, asOf)).days;
    }

    // Audit log activity (last 30 days, grouped by day)
    if (include("audit")) {
      const thirtyDaysAgo = shiftAppTimeZoneDay(asOf, -29);
      const teamId = session.currentTeamId || null;
      results.audit = teamId || seesAllCustomers(session)
        ? await dailyAuditActivity(thirtyDaysAgo, session, asOf)
        : [];
    }

    // Image bed storage trend (last 7 days)
    if (include("image-bed")) {
      const sevenDaysAgo = shiftAppTimeZoneDay(asOf, -6);
      const allOwners = sessionHasPermission(session, "team:manage") || sessionHasPermission(session, "media:manage");
      results.imageBed = await imageUploadTrend(session, sevenDaysAgo, allOwners, asOf);
    }

    return withCacheHeaders(jsonResponse(results), CachePresets.noStore);
  });
}
