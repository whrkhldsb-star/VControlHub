/**
 * Provider adapters for ITSM/IM outbound delivery.
 *
 * - generic_webhook / slack / dingtalk / feishu: HTTPS POST via fetchWebhookSafely
 * - telegram: Bot API sendMessage (public API host, not SSRF-sensitive private IPs)
 *
 * Live vendor SDKs are intentionally not required: failures surface as explicit
 * errors (no fake success).
 */
import { createHmac } from "node:crypto";

import { ValidationError } from "@/lib/errors";
import { failedBeforeSending, fetchWebhookSafely, validateWebhookUrlSyntax } from "@/lib/security/webhook-url";
import { readResponseTextLimited } from "@/lib/http/response-body";
import { stripNul } from "@/lib/text/strip-nul";

import { t } from "@/lib/i18n/service-translations";
import type {
  ItsmConnectionConfig,
  ItsmCredentials,
  ItsmOutboundResult,
  ItsmOutboundTicketPayload,
  ItsmProvider,
} from "./types";
export { verifyInboundSignature, normalizeInboundTicket, decryptFeishuEventPayload } from "./inbound-adapters";

export type ItsmFetch = typeof fetch;
const ITSM_RESPONSE_MAX_BYTES = 64 * 1024;
const fetchImpl: ItsmFetch = (...args) => fetch(...args);

/**
 * The longest text sent to a chat. Telegram refuses a message past 4096
 * characters; DingTalk and Feishu refuse a request past 20 KB, and 3500
 * characters are at most 10.5 KB as UTF-8. A refusal for size is the same on
 * every retry, so a long reply would never reach the channel: it is cut.
 */
const CHAT_TEXT_MAX_CHARS = 3_500;
/** What DingTalk and Feishu still get of a long field next to the text, to stay under their 20 KB. */
const CHAT_FIELD_MAX_CHARS = 1_000;

/** Cut to `max` UTF-16 units, ending in an ellipsis and never in half a character. */
function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max - 1;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}…`;
}

export function buildOutboundBody(
  provider: ItsmProvider,
  payload: ItsmOutboundTicketPayload,
  config: ItsmConnectionConfig,
): { contentType: string; body: string } {
  // A robot with a request size limit gets the long fields shortened; the text carries the excerpt anyway.
  const fieldMax = provider === "dingtalk" || provider === "feishu"
    ? CHAT_FIELD_MAX_CHARS
    : provider === "slack"
      ? 3_000
      : 20_000;
  const field = (value: string) => (Number.isFinite(fieldMax) ? clip(value, fieldMax) : value);
  const base = {
    source: "vcontrolhub",
    eventId: payload.eventId,
    eventType: payload.eventType,
    ticket: {
      id: payload.ticketId,
      title: field(payload.title),
      description: field(payload.description),
      status: payload.status,
      priority: payload.priority,
      category: payload.category ?? null,
    },
    comment: payload.commentBody ? { body: field(payload.commentBody) } : undefined,
    workspace: config.workspace ?? null,
    timestamp: payload.occurredAt ?? new Date().toISOString(),
  };

  const text = clip(
    [
      `[VControlHub] ${payload.eventType}`,
      provider !== "generic_webhook" && payload.eventId ? `Event ${payload.eventId}` : null,
      `#${payload.ticketId.slice(0, 8)} ${payload.title}`,
      `status=${payload.status} priority=${payload.priority}`,
      payload.commentBody ? `comment: ${payload.commentBody}` : payload.description.slice(0, 280),
    ]
      .filter(Boolean)
      .join("\n"),
    CHAT_TEXT_MAX_CHARS,
  );

  if (provider === "slack") {
    return {
      contentType: "application/json",
      body: JSON.stringify({ text, ...base }),
    };
  }
  if (provider === "dingtalk") {
    return {
      contentType: "application/json",
      body: JSON.stringify({
        msgtype: "text",
        text: { content: text },
        ...base,
      }),
    };
  }
  if (provider === "feishu") {
    return {
      contentType: "application/json",
      body: JSON.stringify({
        msg_type: "text",
        content: { text },
        ...base,
      }),
    };
  }
  if (provider === "telegram") {
    return {
      contentType: "application/json",
      body: JSON.stringify({
        chat_id: config.chatId,
        text,
        disable_web_page_preview: true,
      }),
    };
  }
  // generic_webhook
  return {
    contentType: "application/json",
    body: JSON.stringify(base),
  };
}

/**
 * The provider's own verdict in a successful HTTP response, or null when it
 * accepted the message. DingTalk: `errcode` (0 = ok); Feishu: `code` (newer)
 * or `StatusCode` (older robots), 0 = ok. Other providers report failures
 * through the HTTP status.
 */
export const UNKNOWN_RECEIPT = Symbol("unknown receipt");

export function providerRejection(provider: ItsmProvider, body: string): string | null | typeof UNKNOWN_RECEIPT {
  if (provider !== "dingtalk" && provider !== "feishu") return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return UNKNOWN_RECEIPT;
  }
  if (!parsed || typeof parsed !== "object") return UNKNOWN_RECEIPT;
  const code = provider === "dingtalk" ? parsed.errcode : parsed.code ?? parsed.StatusCode;
  if (!Number.isSafeInteger(code)) return UNKNOWN_RECEIPT;
  if (code === 0) return null;
  const message = provider === "dingtalk" ? parsed.errmsg : parsed.msg ?? parsed.StatusMessage;
  return `${provider} rejected the message: ${code}${typeof message === "string" && message ? ` ${message}` : ""}`.slice(0, 500);
}

/** What the other side answered: its HTTP status, then its own verdict. */
async function readReceipt(provider: ItsmProvider, response: Response): Promise<ItsmOutboundResult> {
  const body = stripNul(await readResponseTextLimited(response, ITSM_RESPONSE_MAX_BYTES).catch(() => ""));
  const receipt = { statusCode: response.status, responseBody: body.slice(0, 500) };
  if (!response.ok) {
    const error = `${provider === "telegram" ? "Telegram API" : "Webhook"} HTTP ${response.status}`;
    return { ok: false, ...receipt, outcomeUnknown: response.status >= 500, error };
  }
  // DingTalk and Feishu answer a rejected message with HTTP 200 and an
  // error code in the body (e.g. Feishu 19024 "Key Words Not Found"):
  // that is a failed delivery, to be recorded and retried.
  const rejected = providerRejection(provider, body);
  if (!rejected) return { ok: true, ...receipt };
  if (rejected !== UNKNOWN_RECEIPT) return { ok: false, ...receipt, outcomeUnknown: false, error: rejected };
  return { ok: false, ...receipt, outcomeUnknown: true, error: "Invalid provider receipt; verify delivery before resending" };
}

export async function deliverOutbound(input: {
  provider: ItsmProvider;
  config: ItsmConnectionConfig;
  credentials: ItsmCredentials;
  payload: ItsmOutboundTicketPayload;
}): Promise<ItsmOutboundResult> {
  const packed = buildOutboundBody(input.provider, input.payload, input.config);

  if (input.provider === "telegram") {
    const token = input.credentials.botToken?.trim();
    if (!token) return { ok: false, error: "Telegram botToken is not configured" };
    const chatId = input.config.chatId?.trim();
    if (!chatId) return { ok: false, error: "Telegram chatId is not configured" };
    if (!/^[A-Za-z0-9:_-]{1,512}$/.test(token)) {
      return { ok: false, error: "Telegram botToken format is invalid" };
    }
    const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: packed.body,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      return await readReceipt(input.provider, res);
    } catch (err) {
      const code = failedBeforeSending(err);
      return {
        ok: false,
        outcomeUnknown: !code,
        error: code ? `Telegram could not be reached: ${code}` : err instanceof Error ? err.message : "Telegram delivery failed",
      };
    }
  }

  const webhookUrl = input.config.webhookUrl?.trim();
  if (!webhookUrl) return { ok: false, error: "webhookUrl is not configured" };
  const syntax = validateWebhookUrlSyntax(webhookUrl);
  if (!syntax.ok) return { ok: false, error: syntax.error };

  const deleteHeaderInsensitive = (target: Record<string, string>, name: string) => {
    const lower = name.toLowerCase();
    for (const key of Object.keys(target)) {
      if (key.toLowerCase() === lower) delete target[key];
    }
  };

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.config.headers ?? {})) {
    const lower = key.toLowerCase();
    if (
      lower === "host" ||
      lower === "content-length" ||
      lower === "transfer-encoding" ||
      lower === "connection" ||
      lower === "keep-alive" ||
      lower === "cookie" ||
      lower === "proxy-authorization"
    ) {
      continue;
    }
    headers[key] = value;
  }
  deleteHeaderInsensitive(headers, "content-type");
  headers["Content-Type"] = packed.contentType;
  if (!Object.keys(headers).some((key) => key.toLowerCase() === "user-agent")) {
    headers["User-Agent"] = "VControlHub-ITSM/1.0";
  }
  if (input.provider === "generic_webhook" && input.payload.eventId) {
    deleteHeaderInsensitive(headers, "idempotency-key");
    headers["Idempotency-Key"] = input.payload.eventId;
  }
  if (input.credentials.accessToken) {
    deleteHeaderInsensitive(headers, "authorization");
    headers.Authorization = `Bearer ${input.credentials.accessToken}`;
  }
  if (input.credentials.webhookSecret) {
    deleteHeaderInsensitive(headers, "x-vcontrolhub-signature");
    const sig = createHmac("sha256", input.credentials.webhookSecret)
      .update(packed.body)
      .digest("hex");
    headers["X-VControlHub-Signature"] = `sha256=${sig}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const result = await fetchWebhookSafely(syntax.url, {
      method: "POST",
      headers,
      body: packed.body,
      signal: controller.signal,
    });
    if (!result.ok) {
      return { ok: false, error: result.error, outcomeUnknown: result.dispatched };
    }
    return await readReceipt(input.provider, result.response);
  } catch (err) {
    return {
      ok: false,
      outcomeUnknown: true,
      error: err instanceof Error ? err.message : "Webhook delivery failed",
    };
  } finally {
    clearTimeout(timer);
  }
}

export function assertOutboundReady(provider: ItsmProvider, config: ItsmConnectionConfig, credentials: ItsmCredentials) {
  if (provider === "telegram") {
    if (!credentials.botToken?.trim()) throw new ValidationError(t("backend.itsm.telegramBottokenIsRequired"));
    if (!config.chatId?.trim()) throw new ValidationError(t("backend.itsm.telegramChatidIsRequired"));
    return;
  }
  if (!config.webhookUrl?.trim()) throw new ValidationError(t("backend.itsm.webhookurlIsRequired"));
  const syntax = validateWebhookUrlSyntax(config.webhookUrl);
  if (!syntax.ok) throw new ValidationError(syntax.error);
}
