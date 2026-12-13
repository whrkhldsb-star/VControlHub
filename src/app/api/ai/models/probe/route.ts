import { apiCopy } from "@/lib/i18n/api-copy";

import { fetchModelsFromCredentials } from "@/lib/ai/service";
import { probeModelsSchema } from "@/lib/ai/schema";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return withApiRoute(
    request,
    {
      permission: "ai:manage",
      rateLimit: GENERAL_WRITE_LIMIT,
      errorStatus: 400,
      errorMessage: apiCopy("apiCopy.failed.to.fetch.model.list.d5934edd"),
      bodySchema: probeModelsSchema,
    },
    async ({ body }) => {
      const models = await fetchModelsFromCredentials(body);
      return jsonResponse({ models });
    },
  );
}
