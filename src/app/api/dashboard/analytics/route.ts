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

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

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
    const results: Record<string, unknown> = {};

    if (include("servers")) {
      const twentyFourHoursAgo = new Date(Date.now() - 24 * HOUR_MS);
      results.servers = await hourlyServerUsage(twentyFourHoursAgo, session);
    }

    // Download task trend (last 7 days)
    if (include("downloads")) {
      const sevenDaysAgo = new Date(Date.now() - 7 * DAY_MS);
      results.downloads = (await downloadSummary(session, sevenDaysAgo)).days;
    }

    // Audit log activity (last 30 days, grouped by day)
    if (include("audit")) {
      const thirtyDaysAgo = new Date(Date.now() - 30 * DAY_MS);
      const teamId = session.currentTeamId || null;
      results.audit = teamId || seesAllCustomers(session)
        ? await dailyAuditActivity(thirtyDaysAgo, session)
        : [];
    }

    // Image bed storage trend (last 7 days)
    if (include("image-bed")) {
      const sevenDaysAgo = new Date(Date.now() - 7 * DAY_MS);
      const allOwners = sessionHasPermission(session, "team:manage") || sessionHasPermission(session, "media:manage");
      results.imageBed = await imageUploadTrend(session, sevenDaysAgo, allOwners);
    }

    return withCacheHeaders(jsonResponse(results), CachePresets.noStore);
  });
}
