import { isRecord } from "@/lib/type-guards";
import { interpolate, type Locale } from "./core";
import * as stored from "./dictionaries/stored-sentences";
import * as operations from "./dictionaries/operation-tasks";

export type StructuredMessage = {
  code: string;
  params?: Record<string, string | number>;
};

// Only opt-in text columns carry this envelope. Command output and arbitrary job result JSON stay opaque.
const PREFIX = "vch:msg:1:";

function isStructuredMessage(value: unknown): value is StructuredMessage {
  if (!isRecord(value) || typeof value.code !== "string" || !value.code.trim()) return false;
  const { params } = value;
  return params === undefined || (isRecord(params) && Object.values(params).every(
    (param) => typeof param === "string" || (typeof param === "number" && Number.isFinite(param)),
  ));
}

export function encodeStructuredMessage(message: StructuredMessage): string {
  if (!isStructuredMessage(message)) throw new TypeError("Invalid structured message");
  return PREFIX + JSON.stringify({ code: message.code, params: message.params });
}

/** Match a code in SQL without casting arbitrary remote text to JSON. */
export function structuredMessagePrefix(code?: string): string {
  return code ? PREFIX + '{"code":' + JSON.stringify(code) : PREFIX;
}

export function decodeStructuredMessage(text: string): StructuredMessage | null {
  if (!text.startsWith(PREFIX)) return null;
  try {
    const message: unknown = JSON.parse(text.slice(PREFIX.length));
    return isStructuredMessage(message) ? message : null;
  } catch {
    // A truncated database field must still be readable as text.
    return null;
  }
}

function clipParameters(message: StructuredMessage, length: number): string {
  if (!message.params) return encodeStructuredMessage(message);
  const params = Object.fromEntries(Object.entries(message.params).map(([name, value]) => {
    if (typeof value !== "string") return [name, value];
    const child = decodeStructuredMessage(value);
    return [name, child ? clipParameters(child, length) : value.slice(0, length).toWellFormed()];
  }));
  return encodeStructuredMessage({ code: message.code, params });
}

/** Escaping (especially of a nested reason) counts towards the column's budget too. */
export function limitStoredMessage(text: string, limit = 2000): string {
  if (text.length <= limit) return text;
  const message = decodeStructuredMessage(text);
  if (!message) return text.slice(0, limit).toWellFormed();
  let low = 0;
  let high = limit;
  while (low < high) {
    const length = Math.ceil((low + high) / 2);
    if (clipParameters(message, length).length <= limit) low = length;
    else high = length - 1;
  }
  const clipped = clipParameters(message, low);
  return clipped.length <= limit ? clipped : encodeStructuredMessage({ code: "backend.stored.unavailable" });
}

/** Only the server supplies the service catalog. A name or a command's output stays literal. */
export function localizeStructuredMessage(
  { code, params }: StructuredMessage, locale: Locale, service?: Record<string, string>,
): string | null {
  const catalog = code.startsWith("jobEventsDialog.message.") ? operations[locale] : stored[locale];
  const template = Object.hasOwn(catalog, code) ? catalog[code] : service && Object.hasOwn(service, code) ? service[code] : undefined;
  if (!template) return null;
  if (!params) return template;
  const values = Object.fromEntries(Object.entries(params).map(([name, value]) => {
    const child = typeof value === "string" && decodeStructuredMessage(value);
    return [name, child ? localizeStructuredMessage(child, locale, service) ?? stored[locale]["backend.stored.unavailable"]! : value];
  }));
  return interpolate(template, values);
}

// compat(remove by 2027-06-30): older events share their type with custom messages. Match both fields.
const LEGACY_EVENTS = new Map([
  ["Task completed", { type: "completed", code: "jobEventsDialog.message.completed" }],
  ["Task cancelled", { type: "cancelled", code: "jobEventsDialog.message.cancelled" }],
  ["Background executor heartbeat expired; re-enqueued", { type: "recovered", code: "jobEventsDialog.message.recovered" }],
  ["Background executor heartbeat expired after exhausting attempts", { type: "failed", code: "jobEventsDialog.message.heartbeatExhausted" }],
]);

type EventMessage = { type: string; message: string; workerId: string | null; payload: unknown };

function readJobEventMessage(event: EventMessage): StructuredMessage | null {
  const structured = decodeStructuredMessage(event.message);
  if (structured) return structured;
  if (event.type === "enqueued") {
    const payload = isRecord(event.payload) ? event.payload : null;
    return {
      code: "jobEventsDialog.message.enqueued",
      params: { type: String(payload?.type ?? "-"), priority: String(payload?.priority ?? "-") },
    };
  }
  if (event.type === "claimed") {
    return { code: "jobEventsDialog.message.claimed", params: { worker: event.workerId ?? "-" } };
  }
  const legacy = LEGACY_EVENTS.get(event.message);
  return legacy?.type === event.type ? { code: legacy.code } : null;
}

export function localizeJobEventMessage(event: EventMessage, locale: Locale): string {
  const message = readJobEventMessage(event);
  return message ? localizeStructuredMessage(message, locale) ?? stored[locale]["backend.stored.unavailable"]! : event.message;
}
