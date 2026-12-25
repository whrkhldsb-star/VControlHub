import { randomBytes } from "node:crypto";
import { Client } from "ssh2";
import { WebSocket } from "ws";
import { backgroundCopyLocale } from "@/lib/i18n/api-copy";
import type { Locale } from "@/lib/i18n/core";
import { t } from "@/lib/i18n/service-translations";
import { gatewayCopy, refuseForCapacity, type GatewayCopyKey } from "./frames";
import { SSH_DETACH_TTL_MS } from "./runtime";

// ── Detachable shell sessions ──────────────────────────────────────
//
// A browser connection drops far more often than the shell behind it has any
// reason to die: phones lock their screen, Wi-Fi hands over to mobile data, a
// laptop sleeps, a CDN or an intercontinental link silently loses the socket.
// A terminal that opted in (`keepAlive=1` in the WebSocket URL) keeps its
// shell for SSH_WS_DETACH_TTL_MS after the drop, and every such shell keeps
// its most recent output with absolute byte offsets. A new WebSocket carrying
// `resume=<id>` (and `offset=<bytes it has>`) from the same account on the same
// server and endpoint continues the shell exactly where that browser's output
// stopped. The previous socket may still look open here — a silent network
// drop leaves it half-open until the heartbeat gives up minutes later — so a
// resume takes the shell over from it instead of opening a second shell.
// Programs keep running meanwhile. Without the opt-in the shell ends with the
// WebSocket, exactly as before.

const SSH_MAX_DETACHED_SESSIONS = 32;
/** Terminals one account may have open at once. A reload brings all of them back, so as many are kept. */
const SSH_MAX_TERMINALS_PER_USER = 8;
const activeSshConnectionsByUser = new Map<string, number>();

type ShellEvent = "connected" | "closed" | "failed";
type ShellAudit = (event: ShellEvent, detail: Record<string, string>) => Promise<void>;

export type ShellAttachment = {
  ws: WebSocket;
  /** The language of the page behind this socket. */
  locale: Locale;
  sendOutput: (data: Buffer) => void;
  /** Tell the browser the shell is gone (`closed`, with why) and close the socket. */
  notifyClosed: (message: string, reason: ShellEndReason) => void;
  /** Refuse to go on (`error`) and close the socket; `fatal` when a retry cannot help. */
  fail: (message: string, options?: { code?: number; fatal?: boolean }) => void;
  /** Another connection continues the shell: let go without ending or detaching it. */
  replace: () => void;
};

/**
 * Why a shell ended, as the browser needs it: `exit` (the shell or its
 * login exited) and `idle` (reaped after inactivity) are deliberate, so the
 * browser waits for the user; `lost` (the SSH connection dropped) is retried.
 */
type ShellEndReason = "exit" | "idle" | "lost";

/**
 * Why a shell ended, before it is put into words: a shell outlives the socket
 * that opened it, so the notice is worded for whichever page is attached when
 * it ends, and once more, in the platform's language, for the audit log.
 * `auditReason`: why it closed, in its `server.ssh.closed` row (a gateway shutdown says so).
 */
type ShellNotice = { key: string; vars?: Record<string, string | number>; auditReason?: string };

export type ShellSession = {
  releaseRegistration?: () => void;
  id: string;
  userId: string;
  /**
   * Digest of the sign-in whose cookie opened the shell, or last continued it
   * (see sessionTokenHash; a customer-switched copy of that cookie shares it):
   * signing that sign-in out ends the shell, kept or not.
   */
  sessionTokenHash: string;
  serverId: string;
  endpointHash: string;
  /** Bound to the original owner and server, even after a reconnect. */
  audit: ShellAudit;
  generation: number;
  claiming: boolean;
  authorizationTimer?: NodeJS.Timeout;
  sshClient: Client;
  stream: import("ssh2").ClientChannel | undefined;
  /**
   * Latest grid size the browser asked for. The browser sends it as soon as
   * the socket opens — before SSH authentication finished and the shell
   * exists — so it is kept here and used to open the PTY, instead of the
   * shell starting at ssh2's default 80×24 while the browser shows another
   * grid (remote output then wraps and scrolls in the wrong places).
   */
  window: { rows: number; cols: number } | null;
  /** Opted in to surviving a dropped socket; only such shells keep history. */
  keepAlive: boolean;
  attachment: ShellAttachment | null;
  /** Recent output, oldest first; `historyStart` is the offset of its first byte. */
  history: Buffer[];
  historyBytes: number;
  historyStart: number;
  /** Offset after the last output byte: everything the shell printed so far. */
  outputEnd: number;
  /** Output offset when the last browser went away (replay for clients that send no offset). */
  detachedAt: number | null;
  /** Output is paused because the attached socket was backed up. */
  paused: boolean;
  /** Exit status reported by the remote shell, when it reported one. */
  exit: { code: number | null; signal: string | null } | null;
  detachTimer: NodeJS.Timeout | undefined;
  idleTimer: NodeJS.Timeout | undefined;
  idleTimeoutMs: number;
  ended: boolean;
  /** A failure before the shell opened was already audited, with its reason. */
  failureAudited: boolean;
};

/** Shells a reconnect may continue (keep-alive, not ended), attached or not. */
const resumableSessions = new Map<string, ShellSession>();
/** Every shell not ended yet, kept or not, attached or not. */
const liveShells = new Set<ShellSession>();
/** Of those, the ones no browser is attached to; they count against the caps. */
const detachedSessions = new Map<string, ShellSession>();
const detachedSessionsByUser = new Map<string, number>();

function adjustDetachedCount(userId: string, delta: number) {
  const next = (detachedSessionsByUser.get(userId) ?? 0) + delta;
  if (next <= 0) detachedSessionsByUser.delete(userId);
  else detachedSessionsByUser.set(userId, next);
}

export function setShellPaused(session: ShellSession, paused: boolean) {
  if (session.paused === paused) return;
  session.paused = paused;
  if (paused) session.stream?.pause();
  else session.stream?.resume();
}

/** Audit writes still in flight: a graceful shutdown waits for them before it closes the database. */
const pendingTerminalAudits = new Set<Promise<void>>();

export async function auditTerminal(session: ShellSession, event: ShellEvent, detail: Record<string, string> = {}) {
  const write = session.audit(event, detail);
  pendingTerminalAudits.add(write);
  try {
    await write;
  } finally {
    pendingTerminalAudits.delete(write);
  }
}

export function auditTerminalFailure(session: ShellSession, message: string) {
  if (session.stream || session.ended || session.failureAudited) return;
  session.failureAudited = true;
  void auditTerminal(session, "failed", { message }).catch(() => undefined);
}

/** A notice in words: the gateway's own (capacity, restart) are kept with the shell copy, the rest with the services'. */
function noticeText(notice: ShellNotice, locale: Locale): string {
  return notice.key.startsWith("shell.terminal.")
    ? gatewayCopy(notice.key as GatewayCopyKey, locale, notice.vars)
    : t(notice.key, locale, notice.vars);
}

/** Close the shell and its SSH connection; the attached browser, if any, learns why. */
export function endShellSession(session: ShellSession, notice?: ShellNotice, reason: ShellEndReason = "lost") {
  if (session.ended) return;
  if (session.stream) void auditTerminal(session, "closed", notice?.auditReason ? { reason: notice.auditReason } : {}).catch(() => undefined);
  else if (!session.failureAudited) void auditTerminal(session, "failed", notice ? { message: noticeText(notice, backgroundCopyLocale() ?? "zh") } : {}).catch(() => undefined);
  session.ended = true;
  liveShells.delete(session);
  clearInterval(session.authorizationTimer);
  if (session.detachTimer) clearTimeout(session.detachTimer);
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.detachTimer = undefined;
  session.idleTimer = undefined;
  resumableSessions.delete(session.id);
  if (detachedSessions.delete(session.id)) adjustDetachedCount(session.userId, -1);
  session.history = [];
  session.historyBytes = 0;
  if (notice && session.attachment) session.attachment.notifyClosed(noticeText(notice, session.attachment.locale), reason);
  session.attachment = null;
  try { session.stream?.close(); } catch { /* already closed */ }
  try { session.sshClient.end(); } finally { session.releaseRegistration?.(); }
}

/** Room for one more kept shell: an account at its limit gives up the one it left longest ago. */
function makeRoomToDetach(userId: string): boolean {
  if ((detachedSessionsByUser.get(userId) ?? 0) < SSH_MAX_TERMINALS_PER_USER && detachedSessions.size < SSH_MAX_DETACHED_SESSIONS) return true;
  const oldest = Array.from(detachedSessions.values()).find((kept) => kept.userId === userId);
  if (!oldest) return false;
  endShellSession(oldest);
  return true;
}

/** The browser went away: keep the shell for a reconnect when allowed, else end it. */
export function detachShellSession(session: ShellSession) {
  session.claiming = false;
  session.attachment = null;
  if (session.ended) return;
  if (!session.keepAlive || SSH_DETACH_TTL_MS <= 0 || !session.stream || !(detachedSessions.has(session.id) || makeRoomToDetach(session.userId))) {
    endShellSession(session);
    return;
  }
  session.detachedAt = session.outputEnd;
  // Nobody reads the socket any more: let the program go on, into the history.
  setShellPaused(session, false);
  if (!detachedSessions.has(session.id)) {
    detachedSessions.set(session.id, session);
    adjustDetachedCount(session.userId, 1);
  }
  if (session.detachTimer) clearTimeout(session.detachTimer);
  session.detachTimer = setTimeout(() => endShellSession(session), SSH_DETACH_TTL_MS);
  session.detachTimer.unref?.();
}

/**
 * Claim a shell for a reconnect; null when there is none to continue. A shell
 * that still has a socket attached is taken over from it: the same browser is
 * back, so that socket is a leftover of the drop.
 */
function claimShellSession(id: string, userId: string, serverId: string, endpointHash: string): ShellSession | null {
  const session = resumableSessions.get(id);
  if (!session || session.ended || session.userId !== userId || session.serverId !== serverId || session.endpointHash !== endpointHash) {
    return null;
  }
  session.claiming = true;
  session.generation++;
  session.attachment?.replace();
  session.attachment = null;
  if (detachedSessions.delete(id)) adjustDetachedCount(userId, -1);
  if (session.detachTimer) clearTimeout(session.detachTimer);
  session.detachTimer = undefined;
  return session;
}

export type ShellRequest = {
  url: URL;
  locale: Locale;
  userId: string;
  serverId: string;
  tokenHash: string;
  endpointHash: string;
  idleTimeoutMs: number;
  audit: ShellAudit;
};

/** Claim or create a shell synchronously so two reconnects cannot take the same slot. */
export function acquireShell(ws: WebSocket, request: ShellRequest) {
  const { url, locale, userId, serverId, tokenHash, endpointHash, idleTimeoutMs, audit } = request;
  const keepAlive = SSH_DETACH_TTL_MS > 0 && url.searchParams.get("keepAlive") === "1";
  const resumeId = keepAlive ? url.searchParams.get("resume") : null;
  // How much of that shell's output the browser already has. A client that does not say is sent the output from the
  // moment the last browser went away (`detachedAt`): the right default for any client that does not know what it shows.
  const offsetParam = url.searchParams.get("offset");
  const resumeOffset = offsetParam !== null && /^\d{1,15}$/.test(offsetParam) ? Number(offsetParam) : null;
  // The socket may have gone while the connection was resolved: then it must neither claim a shell nor be counted
  // (its close has already run, and nothing would take the count back).
  if (ws.readyState !== WebSocket.OPEN) return;
  // Another connection is taking this shell over right now. Not fatal: that claim settles within moments, and the
  // browser's next try (seconds away) either continues the shell or opens a new one.
  if (resumeId && resumableSessions.get(resumeId)?.claiming) {
    refuseForCapacity(ws, "SSH resume pending", gatewayCopy("shell.terminal.resumePending", locale), false);
    return;
  }
  // A reconnect continues its shell before the account's cap is counted. The socket it replaces still counts
  // until its close handshake ends — after a network drop it stays half-open for a while — so with a full set of
  // terminals every reconnect after a drop used to be refused as over the cap, the shells waiting behind it.
  const resumedShell = resumeId ? claimShellSession(resumeId, userId, serverId, endpointHash) : null;
  const userConnections = activeSshConnectionsByUser.get(userId) ?? 0;
  if (!resumedShell && userConnections >= SSH_MAX_TERMINALS_PER_USER) {
    refuseForCapacity(ws, "User terminal capacity reached", gatewayCopy("shell.terminal.userLimit", locale, { limit: SSH_MAX_TERMINALS_PER_USER }), true);
    return;
  }
  activeSshConnectionsByUser.set(userId, userConnections + 1);
  ws.once("close", () => {
    const count = (activeSshConnectionsByUser.get(userId) ?? 1) - 1;
    if (count <= 0) activeSshConnectionsByUser.delete(userId);
    else activeSshConnectionsByUser.set(userId, count);
  });
  const shell: ShellSession = resumedShell ?? {
    id: randomBytes(16).toString("hex"),
    userId,
    sessionTokenHash: tokenHash,
    serverId,
    endpointHash,
    audit,
    generation: 1,
    claiming: true,
    sshClient: new Client(),
    stream: undefined,
    window: null,
    keepAlive,
    attachment: null,
    history: [],
    historyBytes: 0,
    historyStart: 0,
    outputEnd: 0,
    detachedAt: null,
    paused: false,
    exit: null,
    detachTimer: undefined,
    idleTimer: undefined,
    idleTimeoutMs,
    ended: false,
    failureAudited: false,
  };
  const resumed = resumedShell !== null;
  if (!resumed) liveShells.add(shell);
  return { shell, resumed, resumeOffset };
}

export function attachShell(shell: ShellSession, attachment: ShellAttachment, tokenHash: string) {
  shell.claiming = false;
  shell.attachment = attachment;
  // The shell now answers to the cookie of the browser attached to it: signing that one out ends it.
  shell.sessionTokenHash = tokenHash;
  shell.detachedAt = null;
  // From here on a reconnect may continue this shell (see claimShellSession).
  if (shell.keepAlive) resumableSessions.set(shell.id, shell);
}

export function endSignedOutShells(tokenHash: string, userId: string | undefined, signoutAll: boolean) {
  for (const shell of [...liveShells]) {
    const matches = signoutAll ? (userId !== undefined && shell.userId === userId) : shell.sessionTokenHash === tokenHash;
    if (matches) endShellSession(shell, { key: "backend.sshTerminal.authFailed" }, "exit");
  }
}

// Idle guard: unlike the ping/pong heartbeat (which only detects a dead
// transport), this reaps a *live but unattended* terminal — an open root
// shell left behind pins an SSH connection + PTY on the target and consumes a
// slot from the global cap. The clock resets on real activity in EITHER
// direction (client keystrokes/resize OR server output), so a user watching
// `tail -f` is never disconnected; only true silence trips it. The limit
// comes from runtime.sshIdleTimeoutSec (0 = never reap), the same setting
// the settings page shows — NOT the legacy env-only WS idle value. A detached
// shell is subject to it as well, so a forgotten terminal cannot outlive it.
export function resetShellIdle(session: ShellSession) {
  if (session.idleTimeoutMs <= 0 || session.ended) return;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    endShellSession(session, { key: "backend.sshTerminal.idleClosed", vars: { minutes: session.idleTimeoutMs / 60_000 } }, "idle");
  }, session.idleTimeoutMs);
  session.idleTimer.unref?.();
}

export function endAllDetachedSessions() {
  for (const session of [...detachedSessions.values()]) endShellSession(session);
}

/**
 * A graceful stop ends every shell, the attached ones too, and waits for their audit rows. Only detached shells
 * were ended before: an attached terminal just stopped with the process, so the audit log had its
 * `server.ssh.connected` and never a `server.ssh.closed`. Each browser is told the gateway is restarting and
 * reconnects on its own once it is back (`lost`).
 */
export async function endAllShellsForShutdown(): Promise<void> {
  for (const shell of [...liveShells]) {
    endShellSession(shell, { key: "shell.terminal.gatewayRestarting", auditReason: "gateway_shutdown" }, "lost");
  }
  await Promise.allSettled([...pendingTerminalAudits]);
}
