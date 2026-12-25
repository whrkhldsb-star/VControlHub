/**
 * One browser's RDP WebSocket: its pre-authentication window, session slot,
 * flow control towards the browser, housekeeping timers and the client
 * instructions it forwards to guacd. Authentication of the first frame and
 * the guacd tunnel live in ./ws-session.
 */
import type { IncomingMessage } from "node:http";
import type { createConnection } from "node:net";
import { WebSocket } from "ws";
import { auditUserAction } from "@/lib/auth/audit-log";
import { createLogger } from "@/lib/logging";
import { closeSocket } from "@/lib/ws/close-socket";
import type { PreAuthLimiter } from "@/lib/ws/pre-auth-limiter";
import { GuacParser, instruction, validateClientInstruction } from "./protocol";
import { GUAC_UPSTREAM_TIMEOUT, RDP_STATUS_IDLE_LIMIT, RDP_STATUS_TIME_LIMIT } from "./status";
import {
  AUTHORIZATION_TIMEOUT_MS, DEAD_TRANSPORT_MS, MAX_CLIPBOARD_BLOBS, MAX_CLIPBOARD_STREAMS, MAX_DROPPED_PER_MINUTE,
  MAX_PING_ECHOES_PER_SECOND, PING_INTERVAL_MS, PRE_AUTH_TICKET_WINDOW_MS, PRE_AUTH_WINDOW_MS, RDP_BATCH_BYTES,
  RDP_FRAME_ANSWER_GIVE_UP_MS, RDP_FRAME_LAG_PAUSE_MS, RDP_FRAME_LAG_RESUME_MS, RDP_PAUSE_BYTES, RDP_RESUME_BYTES,
  RDP_RESUME_POLL_MS, RDP_STATUS_SIGNED_OUT, RDP_STATUS_TAKEN_OVER, REVALIDATE_INTERVAL_MS, TUNNEL_CLOSE_GRACE_MS,
  describeInstruction, initialDesktopSize, normalizeMouse,
} from "./ws-policy";

const logger = createLogger("rdp-ws");

/** Gateway-wide state every connection of one `setupRdpWebSocket` shares. */
export type RdpGateway = {
  /** Session slots held per user. */
  users: Map<string, number>;
  preAuthSockets: PreAuthLimiter;
  authedSessions: number;
  /**
   * The live session of each user on each server. A new connection of the
   * same user to the same server replaces it: that is a reconnect after the
   * old browser connection died unseen (the workbench opens one desktop per
   * server), or a second window — which Windows would take the account's
   * session over for anyway. A desktop on another server, once the user's cap
   * is reached, takes the place of the session whose browser has been silent
   * longest, if one has been silent past PONG_TOLERANCE_MS.
   */
  liveSessions: Map<string, { userId: string; silentMs: () => number; supersede: (reason?: string) => void }>;
  /** Every connection with the digest of the sign-in its session cookie belongs to (see lib/ws/session-signout). */
  connections: Map<WebSocket, { tokenHash: string; getUserId: () => string | undefined; signOut: () => void }>;
  /** Authenticates a connection's first frame (the ticket) and opens its desktop (see ./ws-session). */
  authenticate: (connection: RdpConnection, token: string) => Promise<void>;
};

export class RdpConnection {
  tunnel: ReturnType<typeof createConnection> | undefined;
  readonly desktop: { width: number; height: number };
  lastPongAt = Date.now();
  lastPingAt = Date.now();
  /** Set while this connection holds one of the user's session slots. */
  slotKey: string | undefined;
  userId: string | undefined;
  serverId: string | undefined;
  teamId: string | null = null;
  authenticated = false;
  claiming = false;
  stopped = false;
  revalidate: (() => Promise<void>) | undefined;
  validating = false;
  lastRevalidatedAt = 0;
  authorizationDeadline = 0;
  started = false;
  tunnelPaused = false;
  resumePoll: ReturnType<typeof setInterval> | undefined;
  /**
   * Frames sent to the browser and not yet answered as drawn, oldest first,
   * and the latest timestamp it answered: it answers each timestamp once, so
   * a frame guacd ends with an answered timestamp is never waited for.
   */
  readonly undrawn: { timestamp: number; sentAt: number }[] = [];
  drawnUpTo = -Infinity;
  /**
   * Instructions of one guacd chunk, sent as one WebSocket message: one
   * message per instruction (thousands a second while the screen changes)
   * cost a frame header and Cloudflare's per-message handling each.
   */
  outbox: string[] = [];
  outboxBytes = 0;
  lastInput = Date.now();
  /**
   * The last key or mouse instruction: what the idle limit counts from. Every
   * instruction used to count, the page's 5-second keep-alive included, so a
   * desktop whose page stayed open never reached the limit.
   */
  lastUserInput = Date.now();
  echoWindowStart = 0;
  echoes = 0;
  readonly openedAt = Date.now();
  // Session policy (runtime.sshIdleTimeoutSec-style settings, 0 = unlimited)
  // plus channel feature flags, resolved per connection at authentication.
  idleTimeoutMs = 0;
  maxSessionMs = 0;
  clipboardAllowed = false;
  audioAllowed = false;
  imageMimetypes = ["image/png", "image/jpeg"];
  readonly clipboardStreams = new Map<number, number>();
  /**
   * One "failed" per attempt: guacd's error already recorded why, so the
   * close that follows a failed handshake must not record it a second time.
   */
  failureAudited = false;
  /**
   * Why the session ended, for the "closed" audit: the gateway's own reason,
   * guacd's, or the browser leaving (with its WebSocket close code: 1006 is
   * a connection lost without a goodbye).
   */
  endedBy: string | undefined;
  releaseRegistration: (() => void) | undefined;
  tunnelEnding = false;
  private dropped = 0;
  private droppedSince = 0;
  private droppedTotal = 0;
  private readonly handshakeTimeout: ReturnType<typeof setTimeout>;
  private preAuthTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly input: GuacParser;

  constructor(
    readonly gateway: RdpGateway,
    readonly ws: WebSocket,
    readonly req: IncomingMessage,
    readonly sessionCookie: string,
    readonly tokenHash: string,
    readonly releasePreAuth: () => void,
  ) {
    this.desktop = initialDesktopSize(req.url);
    ws.on("pong", () => { this.lastPongAt = Date.now(); });
    // Windows did not finish the connection in time (host down, port filtered, a slow domain controller).
    this.handshakeTimeout = setTimeout(() => this.close("RDP handshake timed out", 1011, String(GUAC_UPSTREAM_TIMEOUT)), 30_000);
    // No ticket within PRE_AUTH_TICKET_WINDOW_MS: dropped. One presented and still being authorized keeps the
    // remainder of PRE_AUTH_WINDOW_MS (the housekeeping tick enforces that as well).
    this.preAuthTimer = setTimeout(this.expirePreAuth, PRE_AUTH_TICKET_WINDOW_MS);
    this.preAuthTimer.unref?.();
    gateway.connections.set(ws, { tokenHash, getUserId: () => this.userId, signOut: () => this.close("RDP session signed out", 1008, RDP_STATUS_SIGNED_OUT) });
    this.timer = setInterval(() => this.tick(), 5000);
    ws.on("error", () => { this.endTunnel(); });
    ws.on("close", (code: number) => this.onClose(code));
    this.input = new GuacParser((parsed) => this.onClientInstruction(parsed), 16_384);
    ws.on("message", (raw, binary) => this.onMessage(raw, binary));
  }

  frameLagMs() {
    const now = Date.now();
    while (this.undrawn.length && now - this.undrawn[0]!.sentAt > RDP_FRAME_ANSWER_GIVE_UP_MS) this.undrawn.shift();
    return this.undrawn.length ? now - this.undrawn[0]!.sentAt : 0;
  }

  holdBack(paused: boolean) {
    return this.ws.readyState === WebSocket.OPEN &&
      (this.ws.bufferedAmount > (paused ? RDP_RESUME_BYTES : RDP_PAUSE_BYTES) || this.frameLagMs() > (paused ? RDP_FRAME_LAG_RESUME_MS : RDP_FRAME_LAG_PAUSE_MS));
  }

  resumeIfCaughtUp = () => {
    if (!this.tunnelPaused || this.holdBack(true)) return;
    clearInterval(this.resumePoll); this.resumePoll = undefined;
    this.tunnelPaused = false; this.tunnel?.resume();
  };

  flushOutbox() {
    if (!this.outbox.length) return;
    const payload = this.outbox.join("");
    this.outbox = []; this.outboxBytes = 0;
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(payload);
    if (!this.tunnelPaused && this.holdBack(false)) {
      // A slow browser holds guacd back instead of queueing seconds of frames;
      // guacd then paces itself and Windows sends fewer, newer updates.
      this.tunnelPaused = true; this.tunnel?.pause();
      this.resumePoll = setInterval(this.resumeIfCaughtUp, RDP_RESUME_POLL_MS);
    }
  }

  /** Queue one guacd instruction for the browser; a full batch goes out at once. */
  queueForBrowser(text: string) {
    this.outbox.push(text); this.outboxBytes += text.length;
    if (this.outboxBytes >= RDP_BATCH_BYTES) this.flushOutbox();
  }

  audit(event: string, detail: Record<string, string> = {}) {
    if (this.userId && this.serverId) void auditUserAction(this.userId, event, { serverId: this.serverId, ...detail }, undefined, this.teamId).catch(() => {});
  }

  /**
   * Gives the session slot back once: when the browser goes, or at once when
   * a new connection replaces this one (its close handshake with a dead
   * browser can take another 30 s).
   */
  releaseSlot() {
    const { gateway } = this;
    if (!this.userId || !this.authenticated || this.slotKey === undefined) return;
    if (gateway.liveSessions.get(this.slotKey)?.supersede === this.supersede) gateway.liveSessions.delete(this.slotKey);
    this.slotKey = undefined;
    gateway.authedSessions--;
    const count = (gateway.users.get(this.userId) ?? 1) - 1;
    if (count) gateway.users.set(this.userId, count); else gateway.users.delete(this.userId);
  }

  supersede = (reason = "RDP session taken over by a new connection") => {
    this.releaseSlot();
    // Status 521 (taken over): a browser still showing this session explains
    // it and does not reconnect — two windows would otherwise keep taking the
    // desktop from each other.
    this.close(reason, 1000, RDP_STATUS_TAKEN_OVER);
  };

  /** Since the browser last answered a ping or sent anything. */
  silentMs = () => Date.now() - Math.max(this.lastPongAt, this.lastInput);

  /**
   * guacd sits behind the rootless Docker port proxy, which does not always
   * pass a closed socket on: guacd then kept the RDP connection logged in to
   * Windows until its own 15 s input timeout. A reconnect inside that window
   * had to take the session over from the leftover connection: the sign-in
   * screen showed "Other user", and the leftover was kicked off ("Disconnected
   * by other connection"). Tell guacd the user is leaving, then close.
   */
  endTunnel() {
    const socket = this.tunnel;
    if (!socket || socket.destroyed) { this.releaseRegistration?.(); return; }
    if (this.tunnelEnding) return;
    this.tunnelEnding = true;
    if (socket.connecting || !socket.writable) { socket.destroy(); return; }
    socket.end(instruction("disconnect"));
    setTimeout(() => socket.destroy(), TUNNEL_CLOSE_GRACE_MS).unref?.();
  }

  close(reason: string, code = 1011, status = "512") {
    this.stopped = true;
    this.endedBy ??= `gateway: ${reason}`;
    this.flushOutbox();
    clearInterval(this.resumePoll);
    if (this.ws.readyState === WebSocket.OPEN) { this.ws.send(instruction("error", reason, status)); closeSocket(this.ws, code); }
    this.endTunnel();
  }

  /** The browser's session has started: the handshake timer no longer applies. */
  markStarted() {
    this.started = true; this.lastUserInput = Date.now(); clearTimeout(this.handshakeTimeout);
  }

  /** Authenticated: the pre-authentication place and its timer are given back. */
  leavePreAuth() {
    this.releasePreAuth(); clearTimeout(this.preAuthTimer);
  }

  private expirePreAuth = () => {
    this.preAuthTimer = undefined;
    if (this.stopped || this.authenticated) return;
    const left = PRE_AUTH_WINDOW_MS - (Date.now() - this.openedAt);
    if (this.claiming && left > 0) { this.preAuthTimer = setTimeout(this.expirePreAuth, left); this.preAuthTimer.unref?.(); return; }
    this.close("RDP authentication timed out", 1008);
  };

  private tick() {
    const { ws } = this;
    if (this.stopped) return;
    if (!this.authenticated && Date.now() - this.openedAt > PRE_AUTH_WINDOW_MS) { this.close("RDP authentication timed out", 1008); return; }
    // A stalled database query must not suspend revocation checks forever.
    // This watchdog runs independently of the pending authorization promise.
    if (this.validating && Date.now() >= this.authorizationDeadline) { this.close("RDP session authorization expired", 1008); return; }
    // Session/permission revocation is re-checked every 30 s, not on every 5 s
    // tick: three queries per tick per open desktop added up.
    if (this.revalidate && !this.validating && Date.now() - this.lastRevalidatedAt >= REVALIDATE_INTERVAL_MS) {
      this.lastRevalidatedAt = Date.now();
      this.validating = true;
      this.authorizationDeadline = Date.now() + AUTHORIZATION_TIMEOUT_MS;
      void this.revalidate().catch(() => this.close("RDP session authorization expired", 1008)).finally(() => { this.validating = false; });
    }
    // The dead-transport floor always applies; the idle/absolute caps are the
    // admin-configured session policy and default to "as long as the browser".
    // A limit of the policy ends the desktop with its own status: sent as a
    // plain error it read as a dropped connection, and the page reconnected
    // three seconds later.
    if (Date.now() - this.lastInput > DEAD_TRANSPORT_MS) { this.close("RDP browser stopped responding", 1000); return; }
    if (this.started && this.idleTimeoutMs > 0 && Date.now() - this.lastUserInput > this.idleTimeoutMs) { this.close("RDP idle limit reached", 1000, String(RDP_STATUS_IDLE_LIMIT)); return; }
    if (this.maxSessionMs > 0 && Date.now() - this.openedAt > this.maxSessionMs) { this.close("RDP session time limit reached", 1000, String(RDP_STATUS_TIME_LIMIT)); return; }
    if (Date.now() - this.lastPingAt >= PING_INTERVAL_MS && ws.readyState === WebSocket.OPEN) { this.lastPingAt = Date.now(); ws.ping(); }
    if (this.started) {
      // guacd drops clients that stay silent for ~20s, and background tabs get
      // their JS timers throttled, so the browser cannot always keep the
      // protocol alive alone: nop to guacd on its behalf, and ping the browser
      // so a live but idle desktop never trips its receive timeout.
      this.tunnel?.write(instruction("nop"));
      if (ws.readyState === WebSocket.OPEN) ws.send(instruction("", "ping", String(Date.now())));
    }
    if (ws.bufferedAmount > 64_000_000) this.close("RDP backpressure limit reached");
  }

  private onClose(code: number) {
    this.stopped = true;
    this.endedBy ??= `browser: ${code}`;
    clearTimeout(this.handshakeTimeout); clearTimeout(this.preAuthTimer); clearInterval(this.timer); clearInterval(this.resumePoll); this.endTunnel();
    this.gateway.connections.delete(this.ws);
    this.releaseSlot();
    if (this.started) this.audit("server.rdp.closed", { reason: this.endedBy.slice(0, 120), seconds: String(Math.round((Date.now() - this.openedAt) / 1000)) });
    else if (!this.failureAudited) this.audit("server.rdp.failed");
  }

  private async onMessage(raw: WebSocket.RawData, binary: boolean) {
    if (this.stopped) return;
    if (binary) { this.close("Text protocol required", 1008); return; }
    if (this.authenticated) { try { this.input.feed(raw.toString()); } catch { this.close("Invalid RDP input", 1008); } return; }
    if (this.claiming) { this.close("Authentication pending", 1008); return; }
    this.claiming = true;
    await this.gateway.authenticate(this, raw.toString());
  }

  /** A malformed browser instruction is dropped, not fatal, unless the browser keeps sending them. */
  private dropInstruction(parsed: string[]) {
    // Never forwarded, so guacd stays safe; the session goes on.
    const now = Date.now();
    if (now - this.droppedSince > 60_000) { this.droppedSince = now; this.dropped = 0; }
    this.dropped += 1;
    this.droppedTotal += 1;
    if (this.droppedTotal <= 5) logger.warn("dropped an invalid RDP instruction from the browser", { serverId: this.serverId, ...describeInstruction(parsed) });
    if (this.dropped > MAX_DROPPED_PER_MINUTE) this.close(`Unsupported RDP input (${(parsed[0] ?? "").slice(0, 32)})`, 1008);
  }

  /**
   * Clipboard is the only client-created stream type; blobs and end must stay
   * on an index a clipboard instruction allocated this session. False when
   * the instruction ended the session.
   */
  private trackClipboardStream(row: string[]): boolean {
    const index = Number(row[1]);
    if (row[0] === "clipboard") {
      // A client may only keep a handful of clipboard streams open at once;
      // without the cap each instruction could allocate an arbitrary index and
      // grow the set (and guacd state) without bound.
      if (this.clipboardStreams.has(index) || this.clipboardStreams.size >= MAX_CLIPBOARD_STREAMS) { this.close("RDP clipboard limit reached", 1008); return false; }
      this.clipboardStreams.set(index, 0);
    }
    else if (!this.clipboardStreams.has(index)) { this.close(`Unsupported RDP input (${row[0]} on an unknown stream)`, 1008); return false; }
    if (row[0] === "blob") {
      const blobs = this.clipboardStreams.get(index)! + 1;
      if (blobs > MAX_CLIPBOARD_BLOBS) { this.close("RDP clipboard limit reached", 1008); return false; }
      this.clipboardStreams.set(index, blobs);
    }
    if (row[0] === "end") this.clipboardStreams.delete(index);
    return true;
  }

  private onClientInstruction(parsed: string[]) {
    const { ws } = this;
    if (this.stopped) return;
    if (!this.started) { this.close("Unsupported RDP input before the session started", 1008); return; }
    let row = parsed;
    if (!validateClientInstruction(row, { clipboard: this.clipboardAllowed })) {
      const mouse = normalizeMouse(row);
      if (mouse) row = mouse;
      else { this.dropInstruction(parsed); return; }
    }
    // Any validated traffic — keep-alive nops and ping echoes included — proves
    // the browser is still there. Only the keyboard and the mouse say that
    // somebody is using the desktop.
    this.lastInput = Date.now();
    if (row[0] === "key" || row[0] === "mouse") this.lastUserInput = this.lastInput;
    if (row[0] === "sync") {
      const timestamp = Number(row[1]);
      if (timestamp > this.drawnUpTo) this.drawnUpTo = timestamp;
      while (this.undrawn.length && this.undrawn[0]!.timestamp <= this.drawnUpTo) this.undrawn.shift();
      this.resumeIfCaughtUp();
    }
    if (row[0] === "") {
      // Each echo is tiny, but a client that never reads would queue them without limit.
      const now = Date.now();
      if (now - this.echoWindowStart >= 1000) { this.echoWindowStart = now; this.echoes = 0; }
      if (++this.echoes > MAX_PING_ECHOES_PER_SECOND) { this.close("RDP ping flood", 1008); return; }
      if (ws.readyState === WebSocket.OPEN) ws.send(instruction(...row));
      return;
    }
    if (row[0] === "disconnect") { this.endedBy ??= "browser: disconnect"; closeSocket(ws, 1000); this.endTunnel(); return; }
    if (this.clipboardAllowed && (row[0] === "clipboard" || row[0] === "blob" || row[0] === "end") && !this.trackClipboardStream(row)) return;
    if ((this.tunnel?.writableLength ?? 0) > 16_000_000) { this.close("RDP backpressure limit reached"); return; }
    // nop MUST reach guacd: swallowing it is what made guacd log "User is not
    // responding" and kill idle desktops ~20 seconds in.
    this.tunnel?.write(instruction(...row));
  }
}
