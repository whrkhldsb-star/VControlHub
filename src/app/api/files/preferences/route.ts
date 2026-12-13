import { filePreferencesQuerySchema } from "@/lib/files/schema";
import { withApiRoute } from "@/lib/auth/api-guard";
import { FILE_PREFERENCE_LIMIT } from "@/lib/http/rate-limit-presets";
import {
  filePreferenceSchema,
  listFilePreferences,
  updateFilePreference,
} from "@/lib/files/preferences";
import { apiCopy } from "@/lib/i18n/api-copy";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "storage:read",
      querySchema: filePreferencesQuerySchema,
      errorMessage: apiCopy("apiCopy.failed.to.fetch.preferences.ffdd88c2"),
    },
    async ({ session, query }) => {
      return jsonResponse(await listFilePreferences(session, query), {
        headers: { "Cache-Control": "private, no-store" },
      });
    },
  );
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "storage:read",
      rateLimit: FILE_PREFERENCE_LIMIT,
      bodySchema: filePreferenceSchema,
      errorMessage: apiCopy("apiCopy.failed.to.save.preferences.7cb9dce5"),
    },
    async ({ session, body }) => {
      return jsonResponse(await updateFilePreference(session, body));
    },
  );
}
