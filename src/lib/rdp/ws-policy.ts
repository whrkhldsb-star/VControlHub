/**
 * The RDP gateway's limits, statuses and pure helpers, shared by the
 * WebSocket entry (./ws), each connection (./ws-connection) and its
 * authentication and guacd tunnel (./ws-session).
 */
import type { IncomingMessage } from "node:http";
import { getSessionCookieName } from "@/lib/auth/session";
import { ForbiddenError } from "@/lib/errors";
import {
 GUAC_UPSTREAM_ERROR, GUAC_UPSTREAM_NOT_FOUND, GUAC_UPSTREAM_TIMEOUT, GUAC_UPSTREAM_UNAVAILABLE,
 RDP_GATEWAY_SESSION_CAP, RDP_STATUS_CERTIFICATE, RDP_STATUS_DENIED, RDP_STATUS_GATEWAY_DOWN, RDP_STATUS_GATEWAY_FULL,
 RDP_STATUS_TICKET_EXPIRED, isCertificateFailureMessage,
} from "./status";

/** The session cookie of the upgrade request, preferring the `__Host-` copy. */
export function sessionCookieFromUpgrade(req: IncomingMessage) {
 const base = getSessionCookieName();
 const parts = req.headers.cookie?.split(";").map(v => v.trim()) ?? [];
 const raw =
  (!base.startsWith("__Host-") ? parts.find(v => v.startsWith(`__Host-${base}=`)) : undefined) ??
  parts.find(v => v.startsWith(`${base}=`));
 try { return raw ? decodeURIComponent(raw.slice(raw.indexOf("=") + 1)) : ""; } catch { return ""; }
}
/**
 * A healthy browser tunnels a ping every 5 seconds, so ANY policy setting of
 * "never idle" must still not outlive a crashed browser on a half-open TCP
 * connection. This floor is independent of the configurable idle timeout.
 */
export const DEAD_TRANSPORT_MS = 10 * 60_000;
/**
 * WebSocket-level heartbeat. The browser answers pings in its network stack,
 * and they pass Caddy and Cloudflare. When the browser's path dies without a
 * close — a network or proxy switch behind Cloudflare, which keeps the origin
 * connection open — the session stays counted until the 10 minute floor
 * above; a browser silent this long (no pong, nothing sent) gives its slot up
 * to a new desktop once the user's cap is reached (see `liveSessions`).
 *
 * Silence alone does not end a session: a browser that stops reading for a
 * while looks the same from here. Chrome freezes a background tab that keeps
 * using CPU (a desktop decoding frames), and a page that cannot keep up stops
 * reading its busiest stream first — each WebSocket is flow-controlled on its
 * own. Ending those after 60 s without a pong cut the busiest of two desktops
 * every 6–8 minutes in production (10-26), while the other kept answering.
 */
export const PING_INTERVAL_MS = 15_000;
export const PONG_TOLERANCE_MS = 60_000;

/**
 * Bytes queued to the browser before guacd's output is held back, and the
 * level at which it flows again. Everything queued here plays out before the
 * browser sees the result of a click: 4 MB used to sit in front of it (10 s
 * and more on a few-Mbit path through Cloudflare), and a held stream resumed
 * only on the 5-second housekeeping tick.
 */
export const RDP_PAUSE_BYTES = 1_000_000;
export const RDP_RESUME_BYTES = 256_000;
export const RDP_RESUME_POLL_MS = 100;
/** One WebSocket message carries at most this much of a guacd chunk. */
export const RDP_BATCH_BYTES = 256_000;
/**
 * guacd ends every frame with "sync", and the browser answers with the same
 * timestamp once it has drawn the frame. guacd paces itself only by how much
 * that answer's delay grows from one frame to the next, so a queue building
 * up past this process — the kernel's socket buffers, Caddy and Cloudflare,
 * several MB together, where the byte limit above cannot see it — read to it
 * as a longer path, and the desktop fell further and further behind the
 * mouse. A frame still undrawn this long after it left holds guacd back
 * until no frame older than the resume level waits.
 */
export const RDP_FRAME_LAG_PAUSE_MS = 1_500;
export const RDP_FRAME_LAG_RESUME_MS = 500;
/** A frame unanswered this long is not waited for any more. */
export const RDP_FRAME_ANSWER_GIVE_UP_MS = 30_000;
/**
 * Concurrent RDP sessions per user (a reconnect to the same server replaces
 * its old one). Three, so an operator can keep three Windows desktops open.
 */
export const MAX_RDP_SESSIONS_PER_USER = 3;
/** Guacamole status for "too many sessions for this user" (CLIENT_TOO_MANY). */
export const RDP_STATUS_TOO_MANY = "797";
/** Guacamole status for a session taken over by another connection; the browser does not retry it. */
export const RDP_STATUS_TAKEN_OVER = "521";
/** Bounds clipboard sync abuse: ~256 base64 chunks per clipboard transfer. */
export const MAX_CLIPBOARD_BLOBS = 256;
/** Concurrently open client→guacd clipboard streams; the protocol uses one. */
export const MAX_CLIPBOARD_STREAMS = 16;
/** Concurrent authenticated RDP sessions per process. */
export const MAX_RDP_SESSIONS = RDP_GATEWAY_SESSION_CAP;
/**
 * guacd's statuses for a Windows host it could not reach or that failed the connection: passed on as they are, so
 * the page can say "unreachable", "timed out" or "refused" instead of one "connection failed".
 */
const UPSTREAM_STATUSES = new Set([GUAC_UPSTREAM_TIMEOUT, GUAC_UPSTREAM_ERROR, GUAC_UPSTREAM_NOT_FOUND, GUAC_UPSTREAM_UNAVAILABLE].map(String));

/** The status a failed connection is reported with, from guacd's own status and words. */
export function upstreamFailureStatus(status: string, message: string): string {
 if (isCertificateFailureMessage(message)) return String(RDP_STATUS_CERTIFICATE);
 return UPSTREAM_STATUSES.has(status) ? status : "512";
}

/** Where the authentication of a new desktop stood when it failed, and the status that says why. */
export type PreSessionStage = "auth" | "ticket" | "gateway" | "setup";
export function preSessionFailureStatus(stage: PreSessionStage, error: unknown, gatewayFull: boolean): string {
 if (gatewayFull) return String(RDP_STATUS_GATEWAY_FULL);
 if (stage === "auth") return String(RDP_STATUS_DENIED);
 // A ticket refused as such: used, expired, another sign-in's, or minted before the node changed.
 if (stage === "ticket") return String(error instanceof ForbiddenError ? RDP_STATUS_TICKET_EXPIRED : RDP_STATUS_DENIED);
 if (stage === "gateway") return String(RDP_STATUS_GATEWAY_DOWN);
 return "512";
}
/**
 * Credential-less sockets must not be able to squat the session cap: the
 * upgrade gate only keeps a generous headroom for in-flight handshakes, the
 * real MAX_RDP_SESSIONS cap is enforced at authentication, and a socket that
 * never presents a ticket is dropped after this window (well under the 30s
 * ticket TTL — a healthy browser connects immediately after minting).
 */
export const PRE_AUTH_WINDOW_MS = 10_000;
/**
 * A browser sends its ticket in the first frame, right after the socket opens.
 * A socket that has not within this window is dropped by its own timer, rather
 * than at the next 5-second housekeeping tick, so a client that never presents
 * one holds its unauthenticated place for 3 s, not up to 15 s.
 */
export const PRE_AUTH_TICKET_WINDOW_MS = 3_000;
/** Status of a desktop ended because its session cookie was signed out: "session ended", which the browser does not retry. */
export const RDP_STATUS_SIGNED_OUT = "0";
/** Sockets that have not presented a ticket yet, in all and from one address; kept apart from the session cap. */
export const MAX_PRE_AUTH_SOCKETS = 40;
export const MAX_PRE_AUTH_PER_ADDRESS = 12;
/** The browser echoes the gateway's ping every few seconds; more than this per second is a flood. */
export const MAX_PING_ECHOES_PER_SECOND = 20;
export const AUTHORIZATION_TIMEOUT_MS = 5_000;
export const REVALIDATE_INTERVAL_MS = 30_000;
/** Shares the existing loopback SSH service, but never its protocol or credentials. */
/** Guacamole status codes guacd reports when Windows refuses the account. */
export const RDP_STATUS_UNAUTHORIZED = "769";
export const RDP_STATUS_FORBIDDEN = "771";
/**
 * Statuses for a session Windows itself ended: signed out or disconnected
 * from inside Windows (0), taken over by another connection to the same
 * account (521), the idle limit (522), or ended by an administrator or the
 * session time limit (523). The browser shows why and does not reconnect:
 * reconnecting would log the account back in, or take the session back from
 * whoever has it now — who would take it back again.
 */
export const RDP_SESSION_ENDED = new Set(["0", "521", "522", "523"]);
/** How long guacd gets to close its side after the disconnect instruction. */
export const TUNNEL_CLOSE_GRACE_MS = 2_000;
/**
 * Malformed browser instructions are dropped, not fatal: one bad mouse
 * position (switching tabs, resizing the window) used to end the whole
 * desktop session. A browser sending this many a minute is not a desktop in use.
 */
export const MAX_DROPPED_PER_MINUTE = 50;

/**
 * A mouse position the browser computed as negative or fractional — an
 * off-pixel centred desktop gives -1 at its edge — is clamped onto the desktop.
 */
export function normalizeMouse(row: string[]): string[] | null {
 if (row[0] !== "mouse" || row.length !== 4) return null;
 const [x, y, mask] = row.slice(1).map(Number);
 if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isInteger(mask) || mask! < 0 || mask! > 31) return null;
 const clamp = (n: number) => String(Math.min(8192, Math.max(0, Math.floor(n))));
 return ["mouse", clamp(x!), clamp(y!), String(mask)];
}

/** The desktop size a session starts at when the browser does not say. */
const DEFAULT_DESKTOP = { width: 1280, height: 800 };

/**
 * The size the browser's desktop area has, from the WebSocket URL
 * (`/rdp?width=…&height=…`; not a secret, unlike the ticket). Starting the
 * session at that size matters: guacd overwrites a resize request that
 * arrives before Windows' display channel is up with the current size, so the
 * old fixed 1280×800 start often stayed — a desktop smaller than the window,
 * with black bands right and below. Every resize is also a chance for guacd
 * 1.6.0 with FreeRDP 2 to abort the session (GUAC_ASSERT in
 * guac_rdp_gdi_desktop_resize) when it lands mid-paint. guacd rounds the
 * starting width down to a multiple of 4 (and later resize requests to an even
 * width): asking for such a width keeps the browser's later requests equal to
 * it, so they resize nothing.
 */
export function initialDesktopSize(url: string | undefined): { width: number; height: number } {
 let params: URLSearchParams;
 try { params = new URL(url ?? "/", "http://localhost").searchParams; } catch { return DEFAULT_DESKTOP; }
 const width = Number(params.get("width")), height = Number(params.get("height"));
 const valid = (n: number) => Number.isInteger(n) && n >= 200 && n <= 4096;
 if (!valid(width) || !valid(height)) return DEFAULT_DESKTOP;
 return { width: width - (width % 4), height };
}

/** What a dropped instruction looked like, for the log: its numbers, not what was typed. */
export function describeInstruction(row: string[]) {
 const [op = "", ...args] = row;
 return { op: op.slice(0, 32), args: op === "key" ? args.map(() => "<keysym>") : args.slice(0, 6).map((v) => (/^-?[\d.e+]{1,24}$/i.test(v) || v === "NaN" || v === "Infinity" || v === "-Infinity" ? v : `<${v.length} chars>`)) };
}
