import { WebSocket } from "ws";
import { AdvisoryLockBusyError } from "@/lib/concurrency/advisory-lock";
import { t } from "@/lib/i18n/service-translations";
import { registerTerminalSession } from "@/lib/server/terminal-handover";
import { closeSocket } from "@/lib/ws/close-socket";
import { sendSshFrame } from "./frames";
import { bindTerminalInput, terminalOutput } from "./terminal-frames";
import { shellReplay } from "./replay";
import { logger, SSH_DETACH_TTL_MS } from "./runtime";
import {
  acquireShell,
  attachShell,
  detachShellSession,
  endShellSession,
  resetShellIdle,
  setShellPaused,
  type ShellAttachment,
  type ShellRequest,
  type ShellSession,
} from "./shells";
import { prepareShellConnection, type TerminalSshTarget } from "./ssh-transport";

const SSH_AUTH_REVALIDATION_MS = 30_000;
/** A replaced socket that does not finish its close handshake is cut after this. */
const SSH_REPLACED_SOCKET_GRACE_MS = 5_000;
/** Close code of a socket whose shell another connection of the same browser continued. */
export const SSH_CLOSE_REPLACED = 4001;

/** Re-authorization reached a verdict: the account may no longer use this terminal. */
export class TerminalAccessRefused extends Error {
  constructor() { super("SSH terminal access refused"); }
}

type TerminalRequest = ShellRequest & {
  ssh: TerminalSshTarget;
  revalidate: () => Promise<void>;
  flushEarlyMessages: () => void;
};

function terminalLifecycle(ws: WebSocket, shell: ShellSession, { locale, revalidate }: TerminalRequest) {
  const say = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
  const generation = shell.generation;
  const ownsClaim = () => shell.generation === generation && !shell.ended;

  let stopped = false;
  let lastAuthorizedAt = Date.now();
  let authorizationCheck: Promise<boolean> | null = null;
  let drainTimer: NodeJS.Timeout | undefined;
  const releaseAttachment = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(drainTimer);
    drainTimer = undefined;
    if (shell.attachment?.ws === ws) shell.attachment = null;
  };
  const stopTerminal = (message: string, code = 1008, fatal = false) => {
    if (stopped) return;
    releaseAttachment();
    if (ws.readyState === WebSocket.OPEN) {
      sendSshFrame(ws, { type: "error", data: message, ...(fatal ? { fatal: true } : {}) });
      closeSocket(ws, code, "SSH terminal closed");
    }
    // Refusals (revoked access, abuse of the wire protocol) end the shell
    // outright: it must not linger as a resumable session.
    endShellSession(shell);
  };
  /**
   * This socket cannot go on (its send queue is full: the browser cannot keep
   * up or its link died). Close it; a keep-alive shell waits for the reconnect.
   */
  const dropConnection = (code: number) => {
    if (stopped) return;
    releaseAttachment();
    if (ws.readyState === WebSocket.OPEN) closeSocket(ws, code, "SSH terminal connection dropped");
    if (shell.keepAlive) detachShellSession(shell);
    else endShellSession(shell);
  };
  const ensureAuthorized = (force = false): Promise<boolean> => {
    if (!ownsClaim() || (stopped && !force)) return Promise.resolve(false);
    if (authorizationCheck) return authorizationCheck;
    if (!force && Date.now() - lastAuthorizedAt < SSH_AUTH_REVALIDATION_MS) return Promise.resolve(true);
    authorizationCheck = (async () => {
      let deadline: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          revalidate(),
          new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error("Authorization unavailable")), 5_000); }),
        ]);
        lastAuthorizedAt = Date.now();
        return !stopped;
      } catch (error) {
        if (!ownsClaim()) return false;
        if (stopped) { endShellSession(shell); return false; }
        if (error instanceof TerminalAccessRefused) {
          // Access was revoked or the endpoint changed: a retry is refused too.
          stopTerminal(say("backend.sshTerminal.authFailed"), 1008, true);
        } else {
          // The check itself failed (database slow or down). Still fail
          // closed — this socket stops — but keep a kept shell: the
          // reconnect authorizes from scratch before anything flows.
          logger.warn("SSH terminal authorization check unavailable; dropping the connection", { error: error instanceof Error ? error.message : String(error) });
          dropConnection(1011);
        }
        return false;
      } finally { clearTimeout(deadline); authorizationCheck = null; }
    })();
    return authorizationCheck;
  };
  const output = terminalOutput({ ws, shell, isStopped: () => stopped, dropConnection });
  const attachment: ShellAttachment = {
    ws,
    locale,
    sendOutput: output.sendOutput,
    notifyClosed: (message, reason) => {
      releaseAttachment();
      if (ws.readyState === WebSocket.OPEN) {
        sendSshFrame(ws, { type: "closed", data: message, reason });
        closeSocket(ws);
      }
    },
    fail: (message, options) => {
      releaseAttachment();
      if (ws.readyState === WebSocket.OPEN) {
        sendSshFrame(ws, { type: "error", data: message, ...(options?.fatal ? { fatal: true } : {}) });
        if (options?.code !== undefined) closeSocket(ws, options.code, "SSH terminal closed");
        else closeSocket(ws);
      }
    },
    replace: () => {
      releaseAttachment();
      if (ws.readyState === WebSocket.OPEN) {
        sendSshFrame(ws, { type: "closed", data: say("backend.sshTerminal.sessionReplaced"), reason: "replaced" });
        closeSocket(ws, SSH_CLOSE_REPLACED, "SSH shell continued by another connection");
      }
      // A half-open socket never answers the close: cut it so it stops counting.
      const cut = setTimeout(() => ws.terminate(), SSH_REPLACED_SOCKET_GRACE_MS);
      cut.unref?.();
      ws.once("close", () => clearTimeout(cut));
    },
  };
  return {
    attachment, output, ownsClaim, generation, say, ensureAuthorized, stopTerminal, releaseAttachment,
    isStopped: () => stopped,
    startDrain() { drainTimer = output.startDrain(attachment); },
  };
}

/** Bind one browser to its shell. A later claim invalidates pending work from this attachment. */
export async function attachTerminal(ws: WebSocket, request: TerminalRequest) {
  const { serverId, tokenHash, ssh, flushEarlyMessages } = request;
  const claim = acquireShell(ws, request);
  if (!claim) return;
  const { shell, resumed, resumeOffset } = claim;
  const {
    attachment, output, ownsClaim, generation, say, ensureAuthorized, stopTerminal, releaseAttachment, isStopped, startDrain,
  } = terminalLifecycle(ws, shell, request);
  const { reply, sendOutput, shouldPause } = output;
  /** `offset`: where the output that follows starts in the shell's output (see shellReplay). */
  const announceShell = (offset: number, replayTruncated: boolean) => {
    reply({ type: "connected", inputAck: true, heartbeat: true });
    reply({
      type: "session",
      resumeId: shell.keepAlive ? shell.id : null,
      resumed,
      keepAliveMs: shell.keepAlive ? SSH_DETACH_TTL_MS : 0,
      offset,
      // The replay that follows lost its beginning (the history overflowed).
      replayTruncated,
    });
  };

  const connect = resumed ? undefined : prepareShellConnection(shell, attachment, ssh, announceShell);

  bindTerminalInput({
    shell, attachment, ensureAuthorized, releaseAttachment, output,
    isCurrent: () => !isStopped() && ownsClaim() && shell.attachment === attachment,
    reject: code => stopTerminal(say("backend.sshTerminal.connectionClosed"), code),
  });

  ws.on("close", () => {
    if (isStopped() || !ownsClaim()) return;
    releaseAttachment();
    // Opted-in terminals keep their shell for a reconnect; others end here.
    if (shell.keepAlive) detachShellSession(shell);
    else endShellSession(shell);
  });

  // Registration and the final authorization check can outlive the socket.
  // Never dial for a closed browser, and return a claimed shell for the next reconnect.
  clearInterval(shell.authorizationTimer);
  shell.authorizationTimer = setInterval(() => { void ensureAuthorized(true); }, SSH_AUTH_REVALIDATION_MS);
  shell.authorizationTimer.unref?.();
  if (ws.readyState !== WebSocket.OPEN) {
    releaseAttachment();
    if (!resumed) endShellSession(shell);
    if (resumed) detachShellSession(shell);
    return;
  }
  if (!resumed) {
    try {
      shell.releaseRegistration = await registerTerminalSession(serverId, () => {
        shell.sshClient.destroy();
        endShellSession(shell, { key: "backend.sshTerminal.authFailed" });
        if (ws.readyState === WebSocket.OPEN) closeSocket(ws, 1008);
      });
    } catch (error) {
      // A change of the server (a transfer, an Agent install) is under way: the browser tries again by itself.
      if (error instanceof AdvisoryLockBusyError) stopTerminal(say(error.messageKey), 1013);
      else stopTerminal(say("backend.sshTerminal.authFailed"), 1008, true);
      return;
    }
    if (shell.ended) { shell.releaseRegistration(); return; }
  }
  const authorized = await ensureAuthorized(true);
  if (isStopped() || shell.generation !== generation || ws.readyState !== WebSocket.OPEN) return;
  if (shell.ended) {
    // The shell ended while this connection was being authorized.
    sendSshFrame(ws, { type: "closed", data: say("backend.sshTerminal.connectionLost"), reason: "lost" });
    closeSocket(ws);
    return;
  }
  if (!authorized) return;
  // What this browser has not seen yet; planned before attaching resets the detach point.
  const replay = resumed ? shellReplay(shell, resumeOffset) : null;
  attachShell(shell, attachment, tokenHash);
  startDrain();
  flushEarlyMessages();
  // A buffered end frame can synchronously tear down the shell and release its registration.
  if (isStopped() || !ownsClaim() || ws.readyState !== WebSocket.OPEN) return;
  if (replay) {
    // The shell is live: hand over what this browser has not seen yet.
    announceShell(replay.from, replay.truncated);
    if (isStopped()) return;
    resetShellIdle(shell);
    if (replay.data.length > 0) sendOutput(replay.data);
    // A takeover may clear the old pause, but replay can itself fill the new socket.
    if (!isStopped() && !shouldPause()) setShellPaused(shell, false);
    return;
  }
  connect?.();
}
