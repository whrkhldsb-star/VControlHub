/**
 * One browser's RDP WebSocket: its pre-authentication window, session slot,
 * housekeeping timers and the client instructions it forwards to guacd. What
 * guacd draws reaches the browser through ./browser-feed. Authentication of
 * the first frame and the guacd tunnel live in ./ws-session.
 *
 * A browser connection drops far more often than the desktop behind it has any
 * reason to end: a phone locks its screen, the network changes, the page is
 * loaded again, Cloudflare restarts one of its servers. The connection then
 * keeps the desktop at guacd for SSH_WS_DETACH_TTL_MS, as the terminals keep
 * their shells, and a returning browser joins it there. Without that every
 * drop was a new sign-in to Windows, which is slow and which Windows refuses
 * while the account is locked, for whatever reason.
 */
import type { IncomingMessage } from "node:http";
import type { createConnection } from "node:net";
import { WebSocket } from "ws";
import { auditUserAction } from "@/lib/auth/audit-log";
import { config } from "@/lib/config/env";
import { createLogger } from "@/lib/logging";
import { closeSocket } from "@/lib/ws/close-socket";
import type { PreAuthLimiter } from "@/lib/ws/pre-auth-limiter";
import { BrowserFeed } from "./browser-feed";
import { HeldInput } from "./held-input";
import { leaveGuacd } from "./leave-guacd";
import { GuacParser, instruction, validateClientInstruction } from "./protocol";
import { GUAC_UPSTREAM_TIMEOUT, RDP_STATUS_IDLE_LIMIT, RDP_STATUS_TIME_LIMIT } from "./status";
import {
  AUTHORIZATION_TIMEOUT_MS, DEAD_TRANSPORT_MS, MAX_CLIPBOARD_BLOBS, MAX_CLIPBOARD_STREAMS, MAX_DROPPED_PER_MINUTE,
  MAX_PING_ECHOES_PER_SECOND, PING_INTERVAL_MS, PRE_AUTH_TICKET_WINDOW_MS, PRE_AUTH_WINDOW_MS, RDP_STATUS_SIGNED_OUT,
  RDP_STATUS_TAKEN_OVER, REVALIDATE_INTERVAL_MS, describeInstruction, initialDesktopSize, normalizeMouse,
} from "./ws-policy";

const logger = createLogger("rdp-ws");

/** Gateway-wide state every connection of one `setupRdpWebSocket` shares. */
export type RdpGateway = {
  /** Session slots held per user. */
  users: Map<string, number>;
  preAuthSockets: PreAuthLimiter;
  authedSessions: number;
  /**
   * The desktop of each user on each server, shown by a browser or kept for
   * its return. A new connection of the same user to the same server goes on
   * with it and replaces its old connection: that is a reconnect, also after
   * the old browser connection died unseen (the workbench opens one desktop
   * per server), or a second window. A desktop on another server, once the
   * user's cap is reached, takes the place of the one nobody has shown for
   * longest, or whose browser has been silent past PONG_TOLERANCE_MS.
   */
  liveSessions: Map<string, RdpConnection>;
  /** Every connection until it and its desktop are over: a sign-out ends those of its sign-in (see lib/ws/session-signout). */
  connections: Set<RdpConnection>;
  /** How many connections came so far. */
  opened: number;
  /** Authenticates a connection's first frame (the ticket) and opens its desktop (see ./ws-session). */
  authenticate: (connection: RdpConnection, token: string) => Promise<void>;
};

export class RdpConnection {
  tunnel: ReturnType<typeof createConnection> | undefined;
  readonly desktop: { width: number; height: number };
  /** What guacd draws, on its way to this browser. */
  readonly feed: BrowserFeed;
  /** guacd's name for this desktop once it runs, which another connection can join it by. */
  guacdId: string | undefined;
  /** What the desktop was opened with: after a change of the server's address or account it is opened anew. */
  endpointHash = "";
  /** Since when the browser is gone and the desktop is kept for its return. */
  keptSince: number | undefined;
  /** The newest frame nobody saw. */
  private unseenFrame: string | undefined;
  private readonly held = new HeldInput();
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
  /** Its place in the order in which connections came to this gateway. */
  private readonly number: number;
  /** When the desktop was opened, by this connection or the one it was taken over from: what the longest session time counts from. */
  private desktopSince = this.openedAt;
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
  private finished = false;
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
    this.feed = new BrowserFeed(ws, () => this.tunnel);
    ws.on("pong", () => { this.lastPongAt = Date.now(); });
    // Windows did not finish the connection in time (host down, port filtered, a slow domain controller).
    this.handshakeTimeout = setTimeout(() => this.close("RDP handshake timed out", 1011, String(GUAC_UPSTREAM_TIMEOUT)), 30_000);
    // No ticket within PRE_AUTH_TICKET_WINDOW_MS: dropped. One presented and still being authorized keeps the
    // remainder of PRE_AUTH_WINDOW_MS (the housekeeping tick enforces that as well).
    this.preAuthTimer = setTimeout(this.expirePreAuth, PRE_AUTH_TICKET_WINDOW_MS);
    this.preAuthTimer.unref?.();
    this.number = ++gateway.opened;
    gateway.connections.add(this);
    this.timer = setInterval(() => this.tick(), 5000);
    // A "close" follows every error, and decides what becomes of the desktop.
    ws.on("error", () => undefined);
    ws.on("close", (code: number) => this.onClose(code));
    this.input = new GuacParser((parsed) => this.onClientInstruction(parsed), 16_384);
    ws.on("message", (raw, binary) => this.onMessage(raw, binary));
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
    if (gateway.liveSessions.get(this.slotKey) === this) gateway.liveSessions.delete(this.slotKey);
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

  signOut() {
    this.close("RDP session signed out", 1008, RDP_STATUS_SIGNED_OUT);
  }

  /** Since the browser last answered a ping or sent anything; one that is gone comes before every one that may be there. */
  silentMs() {
    return this.keptSince === undefined ? Date.now() - Math.max(this.lastPongAt, this.lastInput) : Number.MAX_SAFE_INTEGER - this.keptSince;
  }

  /** Whether another connection, opened with the same address and account, can go on with this desktop. */
  joinable(endpointHash = this.endpointHash) {
    return this.started && !this.stopped && !this.tunnelEnding && this.guacdId !== undefined && this.tunnel?.destroyed === false
      && this.endpointHash === endpointHash && config.ssh.wsDetachTtlMs > 0;
  }

  /**
   * Whether a connection that came later has the user's desktop on this server
   * already: of two that come for it at once the later is the one somebody
   * looks at, whichever signed in or was let in by guacd first. This one is
   * over then.
   */
  outrun(key: string): boolean {
    const current = this.gateway.liveSessions.get(key);
    if (!current || current.number <= this.number) return false;
    this.close("RDP session taken over by a new connection", 1000, RDP_STATUS_TAKEN_OVER);
    return true;
  }

  /** From here on the user's desktop on this server is this connection's, and whichever had it leaves. False when a later one has it. */
  takeOver(): boolean {
    const { gateway } = this, key = this.slotKey!;
    if (this.outrun(key)) return false;
    gateway.liveSessions.get(key)?.supersede();
    gateway.liveSessions.set(key, this);
    return true;
  }

  endTunnel() {
    const socket = this.tunnel;
    if (!socket || socket.destroyed) { this.releaseRegistration?.(); return; }
    if (this.tunnelEnding) return;
    this.tunnelEnding = true;
    this.letGoOfInput();
    leaveGuacd(socket);
  }

  /** guacd closed its side: the desktop is over. */
  tunnelClosed() {
    this.releaseRegistration?.();
    if (this.keptSince !== undefined) { this.close("guacd closed the connection"); return; }
    this.endedBy ??= "guacd closed the connection";
    if (this.ws.readyState === WebSocket.OPEN) closeSocket(this.ws, 1000);
  }

  private letGoOfInput() {
    const released = this.held.letGo();
    if (released) this.tunnel?.write(released);
  }

  /** guacd goes on drawing while nobody looks. It is answered on the housekeeping tick only, so it draws as rarely as it can. */
  unseen(row: string[]) {
    if (row[0] === "sync") this.unseenFrame = row[1];
  }

  close(reason: string, code = 1011, status = "512") {
    if (this.finished) return;
    this.stopped = true;
    if (this.keptSince === undefined) this.endedBy ??= `gateway: ${reason}`;
    else this.endedBy = `${this.endedBy}; kept ${Math.round((Date.now() - this.keptSince) / 1000)} s: ${reason}`;
    this.feed.flush();
    this.feed.stop();
    if (this.ws.readyState === WebSocket.OPEN) { this.ws.send(instruction("error", reason, status)); closeSocket(this.ws, code); }
    this.endTunnel();
    // No browser is left whose "close" would end it.
    if (this.keptSince !== undefined) this.finish();
  }

  /** The gateway goes down. A browser that is there finds its connection lost, and comes back by itself. */
  abandon(reason: string) {
    if (this.keptSince !== undefined) { this.close(reason); return; }
    this.endedBy ??= `gateway: ${reason}`;
    this.finish();
    this.ws.terminate();
  }

  /**
   * The browser's session has started: the handshake timer no longer applies.
   * A desktop it goes on with stays as old, and as long untouched, as it was:
   * dropping the connection is no way around the session limits.
   */
  markStarted(from?: RdpConnection) {
    this.started = true; clearTimeout(this.handshakeTimeout);
    this.lastUserInput = from?.lastUserInput ?? Date.now();
    if (from) this.desktopSince = from.desktopSince;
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
    if (this.keptSince !== undefined) {
      if (Date.now() - this.keptSince > config.ssh.wsDetachTtlMs) { this.close("the browser did not come back"); return; }
    } else if (Date.now() - this.lastInput > DEAD_TRANSPORT_MS) { this.close("RDP browser stopped responding", 1000); return; }
    if (this.started && this.idleTimeoutMs > 0 && Date.now() - this.lastUserInput > this.idleTimeoutMs) { this.close("RDP idle limit reached", 1000, String(RDP_STATUS_IDLE_LIMIT)); return; }
    if (this.maxSessionMs > 0 && Date.now() - this.desktopSince > this.maxSessionMs) { this.close("RDP session time limit reached", 1000, String(RDP_STATUS_TIME_LIMIT)); return; }
    if (Date.now() - this.lastPingAt >= PING_INTERVAL_MS && ws.readyState === WebSocket.OPEN) { this.lastPingAt = Date.now(); ws.ping(); }
    if (this.started) {
      // guacd drops clients that stay silent for ~20s, and background tabs get
      // their JS timers throttled, so the browser cannot always keep the
      // protocol alive alone: nop to guacd on its behalf, and ping the browser
      // so a live but idle desktop never trips its receive timeout.
      this.tunnel?.write(instruction("nop"));
      if (this.unseenFrame !== undefined) { this.tunnel?.write(instruction("sync", this.unseenFrame)); this.unseenFrame = undefined; }
      if (ws.readyState === WebSocket.OPEN) ws.send(instruction("", "ping", String(Date.now())));
    }
    if (ws.bufferedAmount > 64_000_000) this.close("RDP backpressure limit reached");
  }

  private onClose(code: number) {
    this.endedBy ??= `browser: ${code}`;
    clearTimeout(this.handshakeTimeout); clearTimeout(this.preAuthTimer);
    this.feed.stop();
    if (this.joinable()) { this.keptSince = Date.now(); this.letGoOfInput(); return; }
    this.finish();
  }

  /** The browser connection and the desktop are both over. */
  private finish() {
    if (this.finished) return;
    this.finished = true; this.stopped = true;
    clearInterval(this.timer);
    this.endTunnel();
    this.gateway.connections.delete(this);
    this.releaseSlot();
    if (this.started) this.audit("server.rdp.closed", { reason: (this.endedBy ?? "").slice(0, 160), seconds: String(Math.round(((this.keptSince ?? Date.now()) - this.openedAt) / 1000)) });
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
    if (row[0] === "key" || row[0] === "mouse") { this.lastUserInput = this.lastInput; this.held.track(row); }
    if (row[0] === "sync") this.feed.frameDrawn(Number(row[1]));
    if (row[0] === "") {
      // Each echo is tiny, but a client that never reads would queue them without limit.
      const now = Date.now();
      if (now - this.echoWindowStart >= 1000) { this.echoWindowStart = now; this.echoes = 0; }
      if (++this.echoes > MAX_PING_ECHOES_PER_SECOND) { this.close("RDP ping flood", 1008); return; }
      if (ws.readyState === WebSocket.OPEN) ws.send(instruction(...row));
      return;
    }
    if (row[0] === "disconnect") { this.endedBy ??= "browser: disconnect"; this.endTunnel(); closeSocket(ws, 1000); return; }
    if (this.clipboardAllowed && (row[0] === "clipboard" || row[0] === "blob" || row[0] === "end") && !this.trackClipboardStream(row)) return;
    if ((this.tunnel?.writableLength ?? 0) > 16_000_000) { this.close("RDP backpressure limit reached"); return; }
    // nop MUST reach guacd: swallowing it is what made guacd log "User is not
    // responding" and kill idle desktops ~20 seconds in.
    this.tunnel?.write(instruction(...row));
  }
}
