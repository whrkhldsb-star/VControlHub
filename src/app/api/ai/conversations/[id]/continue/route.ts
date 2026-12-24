import { createAiContinueResponse } from "@/lib/ai/chat-orchestrator";
import { HOSTED_CHAT_TOKEN_PERMISSIONS } from "@/lib/ai/hosted-tools";
import { enforceApiGuard, withApiRoute } from "@/lib/auth/api-guard";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { chatAccountLimited, chatAddressLimited } from "../../../chat-rate-limits";

export const dynamic = "force-dynamic";

/**
 * POST /api/ai/conversations/[id]/continue — resume the AI assistant loop after
 * one or more inline hosted actions have settled, without creating a fake user
 * message. Shares its rate limits with `/api/ai/chat`.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const locale = await getServerLocale();
  const refused = await chatAddressLimited(request, locale);
  if (refused) return refused;

  return withApiRoute(
    request,
    {
      permission: "ai:chat",
      optionalTokenPermissions: HOSTED_CHAT_TOKEN_PERMISSIONS,
      errorMessage: t("apiAiChat.errorMessage", locale),
    },
    async ({ session }) => {
      const overLimit = await chatAccountLimited(session.userId, locale);
      if (overLimit) return overLimit;
      const { id } = await params;
      return createAiContinueResponse({
        conversationId: id,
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
