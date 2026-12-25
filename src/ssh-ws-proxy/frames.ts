import { WebSocket } from "ws";
import { stringifyWithBigInt } from "@/lib/format/bigint-json";
import { readCookieFromHeader } from "@/lib/http/request-cookie";
import { backgroundCopyLocale } from "@/lib/i18n/api-copy";
import { interpolate, type Locale } from "@/lib/i18n/core";
import { en as shellCopyEn, zh as shellCopyZh } from "@/lib/i18n/dictionaries/shell";
import { closeSocket } from "@/lib/ws/close-socket";

export const SSH_MAX_MESSAGE_BYTES = 64 * 1024;
const SSH_MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const SSH_MAX_TOTAL_QUEUED_BYTES = 32 * 1024 * 1024;
let totalQueuedBytes = 0;
const socketQueuedBytes = new WeakMap<WebSocket, number>();

// Account for actual ws queues, including framing and partial drains. A write
// callback can outlive the socket, whose final contribution was removed on close.
export function syncQueuedBytes(ws: WebSocket, amount = ws.bufferedAmount) {
  const previous = socketQueuedBytes.get(ws);
  if (previous === undefined) return 0;
  totalQueuedBytes += amount - previous;
  socketQueuedBytes.set(ws, amount);
  return amount;
}

export function sendSshFrame(ws: WebSocket, frame: object, drop?: (code: number) => void) {
  if (ws.readyState !== WebSocket.OPEN) return;
  const text = stringifyWithBigInt(frame);
  const size = Buffer.byteLength(text);
  // Server frames are unmasked and compression is disabled.
  const bytes = size + (size < 126 ? 2 : size <= 65535 ? 4 : 10);
  const buffered = syncQueuedBytes(ws);
  if (buffered + bytes > SSH_MAX_QUEUED_BYTES || totalQueuedBytes + bytes > SSH_MAX_TOTAL_QUEUED_BYTES) return drop?.(1013);
  try {
    ws.send(text, error => {
      syncQueuedBytes(ws);
      if (error) drop?.(1011);
    });
  } catch {
    drop?.(1011);
  } finally {
    syncQueuedBytes(ws);
  }
}

export function trackSocketQueue(ws: WebSocket) {
  socketQueuedBytes.set(ws, 0);
  syncQueuedBytes(ws);
  ws.on("ping", () => syncQueuedBytes(ws));
  ws.on("close", () => {
    syncQueuedBytes(ws, 0);
    socketQueuedBytes.delete(ws);
  });
}

/** Messages kept for a socket whose session is still being verified; more than this is not a browser opening a shell. */
const EARLY_MESSAGE_BUFFER = 16;

/** Replay the initial resize (and any other early frames) once the attachment is authorized. */
export function bufferEarlyMessages(ws: WebSocket) {
  const earlyMessages: Array<[Buffer | ArrayBuffer | Buffer[], boolean]> = [];
  const bufferEarlyMessage = (raw: Buffer | ArrayBuffer | Buffer[], binary: boolean) => {
    if (earlyMessages.length < EARLY_MESSAGE_BUFFER) earlyMessages.push([raw, binary]);
  };
  ws.on("message", bufferEarlyMessage);
  return () => {
    ws.off("message", bufferEarlyMessage);
    for (const [raw, binary] of earlyMessages.splice(0)) ws.emit("message", raw, binary);
  };
}

/**
 * The gateway's own notices (capacity, restart): kept with the browser's shell copy, worded for the page
 * the socket came from.
 */
export type GatewayCopyKey = "shell.terminal.gatewayFull" | "shell.terminal.userLimit" | "shell.terminal.resumePending" | "shell.terminal.gatewayRestarting";
export function gatewayCopy(key: GatewayCopyKey, locale: Locale, vars?: Record<string, string | number>): string {
  return interpolate((locale === "en" ? shellCopyEn : shellCopyZh)[key] ?? key, vars);
}

/** Explain capacity refusals before closing. A fatal refusal needs the user's intervention. */
export function refuseForCapacity(ws: WebSocket, closeReason: string, message: string, fatal: boolean) {
  sendSshFrame(ws, { type: "error", data: message, ...(fatal ? { fatal: true } : {}) });
  closeSocket(ws, 1013, closeReason);
}

/**
 * The language of the page that opened this socket, chosen as the page
 * chooses it: its language cookie, else the platform default (which this
 * process keeps in step, see startBackgroundCopyLocaleSync). The terminal
 * shows the gateway's notices as they arrive, and they were Chinese for
 * every page.
 */
export function terminalPageLocale(req: import("http").IncomingMessage): Locale {
  const chosen = readCookieFromHeader(req.headers.cookie, "vps-locale");
  return chosen === "en" || chosen === "zh" ? chosen : backgroundCopyLocale() ?? "zh";
}
