import { NextResponse } from "next/server";

import { createAiChatResponse } from "@/lib/ai/chat-orchestrator";
import { CHAT_REQUEST_MAX_BODY_BYTES, chatRequestSchema } from "@/lib/ai/schema";
import { ValidationError } from "@/lib/errors";
import { enforceApiGuard, withApiRoute } from "@/lib/http/api-guard";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { checkRateLimitAsync, getClientIp, rateLimitIpKey } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const AI_CHAT_LIMIT = { maxRequests: 20, windowMs: 60_000 };
// Per address: several users behind one egress used to share the 20/min above (A7-07).
const AI_CHAT_IP_LIMIT = { maxRequests: 120, windowMs: 60_000 };

export async function POST(request: Request) {
  const locale = await getServerLocale();
  // Its own bucket: the bare IP was also the 2FA check's key.
  const rateLimit = await checkRateLimitAsync(`ai-chat:${rateLimitIpKey(getClientIp(request))}`, AI_CHAT_IP_LIMIT);
  if (!rateLimit.allowed) {
    const message = t("apiAiChat.rateLimited", locale);
    return NextResponse.json(
      { code: "RATE_LIMITED", message, error: message },
      {
        status: 429,
        headers: { "Retry-After": String(Math.ceil(rateLimit.retryAfterMs / 1000)) },
      },
    );
  }

  return withApiRoute(
    request,
    {
      permission: "ai:chat",
      optionalTokenPermissions: ["ai:action:approve", "server:read", "server:ssh", "command:read", "command:create", "command:approve", "command:execute", "playbook:read", "playbook:run", "health:read"],
      errorMessage: t("apiAiChat.errorMessage", locale),
      bodySchema: chatRequestSchema,
      // Images and PDFs travel in the request as base64 (up to 8,000,000 characters each by the schema). The default
      // 1 MiB refused every real screenshot with "request body too large" and the composer had already cleared itself.
      maxBodyBytes: CHAT_REQUEST_MAX_BODY_BYTES,
    },
    async ({ session, body }) => {
      const userLimit = await checkRateLimitAsync(`ai-chat-user:${session.userId}`, AI_CHAT_LIMIT);
      if (!userLimit.allowed) {
        const message = t("apiAiChat.rateLimited", locale);
        return NextResponse.json(
          { code: "RATE_LIMITED", message, error: message },
          { status: 429, headers: { "Retry-After": String(Math.ceil(userLimit.retryAfterMs / 1000)) } },
        );
      }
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
            optionalTokenPermissions: ["ai:action:approve", "server:read", "server:ssh", "command:read", "command:create", "command:approve", "command:execute", "playbook:read", "playbook:run", "health:read"],
          });
          return live instanceof Response ? null : live;
        },
        locale,
        signal: request.signal,
      });
    },
  );
}
