
import { createAiChatResponse } from "@/lib/ai/chat-orchestrator";
import { HOSTED_CHAT_TOKEN_PERMISSIONS } from "@/lib/ai/hosted-tools";
import { CHAT_REQUEST_MAX_BODY_BYTES, chatRequestSchema } from "@/lib/ai/schema";
import { ValidationError } from "@/lib/errors";
import { enforceApiGuard, withApiRoute } from "@/lib/auth/api-guard";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { chatAccountLimited, chatAddressLimited } from "../chat-rate-limits";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const locale = await getServerLocale();
  const refused = await chatAddressLimited(request, locale);
  if (refused) return refused;

  return withApiRoute(
    request,
    {
      permission: "ai:chat",
      optionalTokenPermissions: HOSTED_CHAT_TOKEN_PERMISSIONS,
      errorMessage: t("apiAiChat.errorMessage", locale),
      bodySchema: chatRequestSchema,
      // Images and PDFs travel in the request as base64 (up to 8,000,000 characters each by the schema). The default
      // 1 MiB refused every real screenshot with "request body too large" and the composer had already cleared itself.
      maxBodyBytes: CHAT_REQUEST_MAX_BODY_BYTES,
    },
    async ({ session, body }) => {
      const overLimit = await chatAccountLimited(session.userId, locale);
      if (overLimit) return overLimit;
      const content = (body.content ?? body.message ?? "").trim();
      if (!body.conversationId || !content) {
        throw new ValidationError(t("apiAiChat.missingParams", locale));
      }
      return createAiChatResponse({
        body: { ...body, conversationId: body.conversationId, content },
        session,
        reloadSession: async () => {
          const live = await enforceApiGuard({
            request,
            permission: "ai:chat",
            optionalTokenPermissions: HOSTED_CHAT_TOKEN_PERMISSIONS,
          });
          return live instanceof Response ? null : live;
        },
        locale,
        signal: request.signal,
      });
    },
  );
}
