import { apiCopy } from "@/lib/i18n/api-copy";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { getUserPreferences, saveUserPreferences, preferencesSchema } from "@/lib/preferences/service";
import { withCacheHeaders, CachePresets } from "@/lib/cache";
import { jsonResponse } from "@/lib/http/json-response";
import { encodeExpectedTeam } from "@/lib/http/expected-team";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { requireAuth: true, errorMessage: apiCopy("apiCopy.failed.to.fetch.preferences.ffdd88c2") },
    async ({ session }) => {
      const prefs = await getUserPreferences(session);

      // Preferences mutate via PUT and are read immediately after save (multi-tab /
      // AutoProbe). shortLived would serve stale widgets/probe settings for up to
      // max-age+swr; use no-store so GET always reflects the latest DB row.
      return withCacheHeaders(jsonResponse(prefs, { headers: {
        "X-Preferences-User": encodeURIComponent(session.userId),
        "X-Preferences-Team": encodeExpectedTeam(session.currentTeamId ?? null),
      } }), CachePresets.noStore);
    },
  );
}

export async function PUT(request: Request) {
  return withApiRoute(
    request,
    {
      requireAuth: true,
      rateLimit: GENERAL_WRITE_LIMIT,
      bodySchema: preferencesSchema,
      errorMessage: apiCopy("apiCopy.failed.to.save.preferences.7cb9dce5"),
    },
    async ({ session, body }) => {
      const prefs = await saveUserPreferences(session, body);
      return jsonResponse(prefs);
    },
  );
}
