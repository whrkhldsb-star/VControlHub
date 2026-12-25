/**
 * Provider adapters for ITSM/IM outbound delivery.
 *
 * - generic_webhook / slack / dingtalk / feishu: HTTPS POST via fetchWebhookSafely
 * - telegram: Bot API sendMessage (public API host, not SSRF-sensitive private IPs)
 *
 * Live vendor SDKs are intentionally not required: failures surface as explicit
 * errors (no fake success).
 */
import { createDecipheriv, createHmac, timingSafeEqual, createHash } from "node:crypto";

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

type HeaderReader = { get(name: string): string | null };

function hexEquals(providedHex: string, expectedHex: string): boolean {
  try {
    const a = Buffer.from(providedHex, "hex");
    const b = Buffer.from(expectedHex, "hex");
    return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function textEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

/** Within five minutes of now: replayed callbacks are refused by the providers that sign a timestamp. */
function freshTimestamp(value: string | null, unit: "s" | "ms"): boolean {
  const n = Number(value);
  if (!Number.isFinite(n)) return false;
  const ms = unit === "s" ? n * 1000 : n;
  return Math.abs(Date.now() - ms) <= 5 * 60_000;
}

/**
 * Each provider signs its callbacks its own way; the page shows an
 * inbound address for all of them, and only the generic `sha256=HMAC(body)`
 * form was ever accepted, so none of the native callbacks could verify:
 * Telegram sends a secret token header, Slack `v0=HMAC("v0:ts:body")`,
 * DingTalk `base64(HMAC("ts\nsecret"))`, Feishu/Lark `sha256(ts+nonce+key+body)`.
 */
export function verifyInboundSignature(input: {
  rawBody: string;
  headerSignature: string | null | undefined;
  secret: string | undefined;
  provider?: string | null;
  headers?: HeaderReader | null;
}): { ok: true } | { ok: false; error: string } {
  const secret = input.secret?.trim();
  if (!secret) {
    // Open inbound without secret is rejected at service layer for pure inbound;
    // when secret missing here treat as soft pass only if explicitly allowed by caller.
    return { ok: false, error: "Inbound webhook secret is not configured" };
  }
  const headers = input.headers ?? null;
  const provider = (input.provider ?? "").toLowerCase();
  if (provider === "telegram") {
    const token = (headers?.get("x-telegram-bot-api-secret-token") ?? "").trim();
    if (!token) return { ok: false, error: "Missing X-Telegram-Bot-Api-Secret-Token header" };
    return textEquals(token, secret) ? { ok: true } : { ok: false, error: "Telegram secret token mismatch" };
  }
  if (provider === "slack") {
    const timestamp = headers?.get("x-slack-request-timestamp") ?? null;
    const signature = (headers?.get("x-slack-signature") ?? input.headerSignature ?? "").trim();
    if (!timestamp || !signature) return { ok: false, error: "Missing Slack signature headers" };
    if (!freshTimestamp(timestamp, "s")) return { ok: false, error: "Slack request timestamp is too old" };
    const expected = createHmac("sha256", secret).update(`v0:${timestamp}:${input.rawBody}`).digest("hex");
    return hexEquals(signature.replace(/^v0=/, ""), expected) ? { ok: true } : { ok: false, error: "Slack signature mismatch" };
  }
  if (provider === "dingtalk") {
    const timestamp = headers?.get("timestamp") ?? null;
    const sign = (headers?.get("sign") ?? "").trim();
    if (!timestamp || !sign) return { ok: false, error: "Missing DingTalk timestamp/sign headers" };
    if (!freshTimestamp(timestamp, "ms")) return { ok: false, error: "DingTalk timestamp is too old" };
    const expected = createHmac("sha256", secret).update(`${timestamp}\n${secret}`).digest("base64");
    return textEquals(sign, expected) ? { ok: true } : { ok: false, error: "DingTalk signature mismatch" };
  }
  if (provider === "feishu" || provider === "lark") {
    const timestamp = headers?.get("x-lark-request-timestamp") ?? null;
    const nonce = headers?.get("x-lark-request-nonce") ?? null;
    const signature = (headers?.get("x-lark-signature") ?? "").trim();
    if (!timestamp || nonce === null || !signature) return { ok: false, error: "Missing Lark signature headers" };
    if (!freshTimestamp(timestamp, "s")) return { ok: false, error: "Lark request timestamp is too old" };
    const expected = createHash("sha256").update(`${timestamp}${nonce}${secret}${input.rawBody}`).digest("hex");
    return hexEquals(signature, expected) ? { ok: true } : { ok: false, error: "Lark signature mismatch" };
  }
  const header = (input.headerSignature ?? "").trim();
  if (!header) return { ok: false, error: "Missing signature header" };

  const provided = header.startsWith("sha256=") ? header.slice("sha256=".length) : header;
  const expected = createHmac("sha256", secret).update(input.rawBody).digest("hex");
  // HMAC-only: accept hex digest (binary or hex-string form). Do NOT accept raw secret
  // as a shared token — that weakens verification to bearer-secret equivalence.
  try {
    const a = Buffer.from(provided, "hex");
    const b = Buffer.from(expected, "hex");
    if (a.length > 0 && a.length === b.length && timingSafeEqual(a, b)) {
      return { ok: true };
    }
  } catch {
    // Invalid hex encoding — fall through to string compare of digests.
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length === b.length && timingSafeEqual(a, b)) {
    return { ok: true };
  }
  return { ok: false, error: "Invalid webhook signature" };
}

/** First non-empty trimmed string among the candidates, cut to `max` characters. */
function firstText(max: number, ...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, max);
  }
  return null;
}

function objectField(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = raw[key];
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The receipt key of a delivery: the sender's own event id while it fits (256 characters), so the event log shows
 * what the sender calls it, and the SHA-256 digest of a longer one. An id starting with "sha256:" is digested as
 * well, so a literal id can never equal the digest of a longer one. */
function eventIdentity(...values: unknown[]): string | null {
  for (const value of values) {
    if (value == null) continue;
    if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
    if (typeof value !== "string") throw new ValidationError(t("apiCopy.validation.invalidValue"), { field: "externalId" });
    const id = value.trim();
    if (!id) continue;
    if (id.length <= 256 && !id.startsWith("sha256:")) return id;
    return "sha256:" + createHash("sha256").update(id).digest("hex");
  }
  return null;
}

/**
 * Map the loosely shaped payloads ITSM/IM providers send onto ticket fields.
 * The signature proves who sent the body, not that its fields are sane, so
 * every field is bounded before it reaches a ticket or the event log.
 */
export function normalizeInboundTicket(raw: Record<string, unknown>, provider?: string): {
  eventType: string;
  externalId: string | null;
  title: string | null;
  description: string | null;
  status: string | null;
  invalidStatus: boolean;
  priority: string | null;
  category: string | null;
  ticketId: string | null;
  commentBody: string | null;
} {
  const normalizedProvider = (provider ?? "").toLowerCase();
  if (normalizedProvider === "telegram" && "update_id" in raw) {
    const message = objectField(raw, "message");
    raw = { externalId: raw.update_id, text: message.text };
  } else if (normalizedProvider === "slack" && raw.type === "event_callback") {
    const event = objectField(raw, "event");
    const isMessage = (event.type === "message" || event.type === "app_mention") && !event.bot_id && !event.subtype;
    raw = { externalId: raw.event_id, text: isMessage ? event.text : undefined };
  } else if (normalizedProvider === "dingtalk" && ("msgId" in raw || (raw.text && typeof raw.text === "object"))) {
    const textObj = objectField(raw, "text");
    const content = typeof textObj.content === "string" ? textObj.content : typeof raw.text === "string" ? raw.text : undefined;
    raw = {
      eventType: typeof raw.msgtype === "string" ? `dingtalk.${raw.msgtype}` : "dingtalk.message",
      externalId: raw.msgId ?? raw.eventId ?? raw.id,
      text: content,
    };
  } else if ((normalizedProvider === "feishu" || normalizedProvider === "lark") && ("header" in raw || "event" in raw)) {
    const header = objectField(raw, "header");
    const event = objectField(raw, "event");
    const message = objectField(event, "message");
    const rawContent = typeof message.content === "string" ? message.content : undefined;
    let decodedText: string | undefined;
    if (rawContent) {
      try {
        const parsedContent = JSON.parse(rawContent) as Record<string, unknown>;
        if (typeof parsedContent.text === "string") decodedText = parsedContent.text;
        else if (typeof parsedContent.title === "string") decodedText = parsedContent.title;
      } catch {
        decodedText = rawContent;
      }
    } else if (typeof event.text === "string") {
      decodedText = event.text;
    }
    raw = {
      eventType: typeof header.event_type === "string" ? header.event_type : "feishu.message",
      externalId: message.message_id ?? header.event_id ?? raw.uuid,
      text: decodedText,
    };
  }
  const ticket = objectField(raw, "ticket");
  const comment = objectField(raw, "comment");
  const text = firstText(10_000, raw.text, raw.message);
  const status = [ticket.status, raw.status].find((value) => value != null && !(typeof value === "string" && !value.trim()));
  return {
    eventType: firstText(64, raw.eventType, raw.type) ?? "ticket.update",
    externalId: eventIdentity(raw.externalId, raw.eventId, raw.id),
    title: firstText(256, ticket.title, raw.title) ?? (text ? text.slice(0, 120) : null),
    description: firstText(10_000, ticket.description, raw.description) ?? text,
    status: firstText(32, status),
    invalidStatus: status !== undefined && (typeof status !== "string" || status.trim().length > 32),
    priority: firstText(32, ticket.priority, raw.priority),
    category: firstText(64, ticket.category, raw.category),
    ticketId: firstText(64, ticket.id, raw.ticketId),
    commentBody: firstText(10_000, comment.body, raw.commentBody),
  };
}

/** Decrypt a Feishu/Lark AES-256-CBC encrypted callback body (`{ encrypt: "<base64>" }`). */
export function decryptFeishuEventPayload(encrypted: string, encryptKey: string): Record<string, unknown> {
  const key = createHash("sha256").update(encryptKey).digest();
  const raw = Buffer.from(encrypted, "base64");
  if (raw.length <= 16) throw new ValidationError(t("apiCopy.validation.invalidValue"), { field: "encrypt" });
  const iv = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(plaintext);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ValidationError(t("apiCopy.validation.invalidValue"), { field: "encrypt" });
  }
  return parsed as Record<string, unknown>;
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
