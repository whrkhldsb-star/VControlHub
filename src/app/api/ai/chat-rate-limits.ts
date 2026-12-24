import { jsonResponse } from "@/lib/http/json-response";
import { t, type Locale } from "@/lib/i18n/translations";
import { checkRateLimitAsync, getClientIp, rateLimitIpKey } from "@/lib/rate-limit";

/** A question and the continuation of an answer draw on the same two buckets. */
const AI_CHAT_LIMIT = { maxRequests: 20, windowMs: 60_000 };
// Per address: several users behind one egress used to share the 20/min above.
const AI_CHAT_IP_LIMIT = { maxRequests: 120, windowMs: 60_000 };

async function limited(key: string, limit: typeof AI_CHAT_LIMIT, locale: Locale): Promise<Response | null> {
  const result = await checkRateLimitAsync(key, limit);
  if (result.allowed) return null;
  const message = t("apiAiChat.rateLimited", locale);
  return jsonResponse(
    { code: "RATE_LIMITED", message, error: message },
    { status: 429, headers: { "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) } },
  );
}

/** The answer to a request over its address's limit, or null. Its own bucket: the bare IP was also the 2FA check's key. */
export function chatAddressLimited(request: Request, locale: Locale) {
  return limited(`ai-chat:${rateLimitIpKey(getClientIp(request))}`, AI_CHAT_IP_LIMIT, locale);
}

/** The answer to a request over its account's limit, or null. */
export function chatAccountLimited(userId: string, locale: Locale) {
  return limited(`ai-chat-user:${userId}`, AI_CHAT_LIMIT, locale);
}
