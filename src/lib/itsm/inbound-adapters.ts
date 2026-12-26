import { createDecipheriv, createHmac, timingSafeEqual, createHash } from "node:crypto";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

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
