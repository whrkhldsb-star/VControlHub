import { apiCopy } from "@/lib/i18n/api-copy";

import { fetchModelsFromCredentials } from "@/lib/ai/service";
import { AiProviderHttpError } from "@/lib/ai/provider-errors";
import { probeModelsSchema } from "@/lib/ai/schema";
import { withApiRoute } from "@/lib/auth/api-guard";
import { apiError } from "@/lib/http/api-error";
import { t } from "@/lib/i18n/service-translations";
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
      try {
        const models = await fetchModelsFromCredentials(body);
        return jsonResponse({ models });
      } catch (error) {
        if (!AiProviderHttpError.isFailure(error)) throw error;
        const { failureKind, status } = error;
        const message = failureKind === "access"
          ? apiCopy("apiCopy.ai.models.access", { status })
          : failureKind === "request"
            ? apiCopy("apiCopy.ai.models.endpoint", { status })
            : t(`apiAiChat.providerError.${failureKind}`, { status });
        return apiError({ code: "EXTERNAL_SERVICE_ERROR", status: 400, message });
      }
    },
  );
}
