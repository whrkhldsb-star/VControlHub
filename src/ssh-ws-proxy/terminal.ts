import { WebSocket } from "ws";
import { t } from "@/lib/i18n/service-translations";
import { registerTerminalSession } from "@/lib/server/terminal-handover";
import { closeSocket } from "@/lib/ws/close-socket";
import { sendSshFrame, SSH_MAX_MESSAGE_BYTES, syncQueuedBytes } from "./frames";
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
} from "./shells";
import { prepareShellConnection, type TerminalSshTarget } from "./ssh-transport";

const SSH_AUTH_REVALIDATION_MS = 30_000;
/** A replaced socket that does not finish its close handshake is cut after this. */
const SSH_REPLACED_SOCKET_GRACE_MS = 5_000;
/** Close code of a socket whose shell another connection of the same browser continued. */
export const SSH_CLOSE_REPLACED = 4001;
/** The attached socket is backed up: pause the shell's output until it drains. */
const SSH_PAUSE_QUEUED_BYTES = 1024 * 1024;
const SSH_RESUME_QUEUED_BYTES = 256 * 1024;
/** No `output-ack` for this long while paused: assume the acks are lost and let the shell go on. */
const SSH_OUTPUT_ACK_STALL_MS = 30_000;
/** The browser probes once per heartbeat interval; a client pinging faster than this is not a browser. */
const SSH_MAX_PINGS_PER_SECOND = 20;
let pendingSshInputBytes = 0;

/** Re-authorization reached a verdict: the account may no longer use this terminal. */
export class TerminalAccessRefused extends Error {
	constructor() { super("SSH terminal access refused"); }
}

type TerminalRequest = ShellRequest & {
	ssh: TerminalSshTarget;
	revalidate: () => Promise<void>;
	flushEarlyMessages: () => void;
};

/** Bind one browser to its shell. A later claim invalidates pending work from this attachment. */
export async function attachTerminal(ws: WebSocket, request: TerminalRequest) {
	const { locale, serverId, tokenHash, ssh, revalidate, flushEarlyMessages } = request;
	const claim = acquireShell(ws, request);
	if (!claim) return;
	const { shell, resumed, resumeOffset } = claim;
	const say = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
	const generation = shell.generation;
	const ownsClaim = () => shell.generation === generation && !shell.ended;

	let stopped = false;
	let lastAuthorizedAt = Date.now();
	let authorizationCheck: Promise<boolean> | null = null;
	let pendingInputBytes = 0;
	let pendingInputMessages = 0;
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
	// Browsers opting into output-ack also bound xterm's outstanding parser work.
	let outputAckEnabled = false;
	let unackedOutputBytes = 0;
	let lastOutputAckAt = 0;
	const shouldPause = () => ws.bufferedAmount > SSH_PAUSE_QUEUED_BYTES || (outputAckEnabled && unackedOutputBytes > SSH_PAUSE_QUEUED_BYTES);
	const reply = (message: Record<string, unknown>) => {
		if (!stopped) sendSshFrame(ws, message, dropConnection);
	};
	const sendOutput = (data: Buffer) => {
		if (stopped || ws.readyState !== WebSocket.OPEN) return;
		reply({ type: "output", data: data.toString("base64") });
		if (stopped) return;
		if (outputAckEnabled) unackedOutputBytes += data.length;
		if (shouldPause()) setShellPaused(shell, true);
	};
	const attachment: ShellAttachment = {
		ws,
		locale,
		sendOutput,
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

	let pingWindowStart = 0;
	let pingsInWindow = 0;
	ws.on("message", (raw, binary) => {
		if (stopped || !ownsClaim() || shell.attachment !== attachment) return;
		try {
			const text = raw.toString();
			const messageBytes = Buffer.byteLength(text);
			if (binary || messageBytes > SSH_MAX_MESSAGE_BYTES) throw new Error("Invalid message");
			const msg = JSON.parse(text);
			if (!msg || typeof msg !== "object") throw new Error("Invalid message");
			if (msg.type === "ping") {
				// The browser checks that this socket still reaches the gateway
				// (browsers cannot see WebSocket pings). Not shell activity.
				if (msg.id !== undefined && (!Number.isSafeInteger(msg.id) || msg.id < 0)) throw new Error("Invalid ping");
				const now = Date.now();
				if (now - pingWindowStart >= 1_000) { pingWindowStart = now; pingsInWindow = 0; }
				if (++pingsInWindow > SSH_MAX_PINGS_PER_SECOND) throw new Error("Too many pings");
				reply({ type: "pong", ...(msg.id !== undefined ? { id: msg.id } : {}) });
				return;
			}
			if (msg.type === "output-ack") {
				// Bytes the browser has rendered. Not shell activity, and never queued behind input.
				if (!Number.isSafeInteger(msg.bytes) || msg.bytes < 0) throw new Error("Invalid output ack");
				outputAckEnabled = true;
				lastOutputAckAt = Date.now();
				unackedOutputBytes = Math.max(0, unackedOutputBytes - msg.bytes);
				return;
			}
			if (msg.type === "end") {
				// The user closed this terminal: end the shell rather than keep it for a reconnect.
				releaseAttachment();
				endShellSession(shell);
				if (ws.readyState === WebSocket.OPEN) closeSocket(ws, 1000, "SSH terminal closed");
				return;
			}
			if (pendingInputMessages >= 64 || pendingInputBytes + messageBytes > 256 * 1024 || pendingSshInputBytes + messageBytes > 8 * 1024 * 1024) throw new Error("Input queue full");
			if (msg.type === "input") {
				if (typeof msg.data !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(msg.data)) throw new Error("Invalid input");
				if (msg.id !== undefined && (!Number.isSafeInteger(msg.id) || msg.id < 1)) throw new Error("Invalid input sequence");
			} else if (msg.type === "resize") {
				if (!Number.isSafeInteger(msg.rows) || msg.rows < 1 || msg.rows > 500 || !Number.isSafeInteger(msg.cols) || msg.cols < 1 || msg.cols > 1000) throw new Error("Invalid resize");
			} else throw new Error("Invalid message type");
			pendingInputBytes += messageBytes;
			pendingSshInputBytes += messageBytes;
			pendingInputMessages++;
			void ensureAuthorized().then(async (allowed) => {
				if (!allowed || stopped || !ownsClaim() || shell.attachment !== attachment) return;
				if (msg.type === "resize") shell.window = { rows: msg.rows, cols: msg.cols };
				const sshStream = shell.stream;
				if (!sshStream) return;
				resetShellIdle(shell);
				if (msg.type === "input") {
					if (sshStream.writableLength > 1024 * 1024) { stopTerminal(say("backend.sshTerminal.connectionClosed"), 1013); return; }
					if (msg.id === undefined) {
						// Existing clients retain their original wire protocol.
						sshStream.write(Buffer.from(msg.data, "base64"));
					} else {
						await new Promise<void>((resolve, reject) => {
							sshStream.write(Buffer.from(msg.data, "base64"), (error?: Error | null) => error ? reject(error) : resolve());
						});
						reply({ type: "input-ack", id: msg.id });
					}
				} else sshStream.setWindow(msg.rows, msg.cols, 0, 0);
			}).catch(() => stopTerminal(say("backend.sshTerminal.connectionClosed"))).finally(() => {
				pendingInputBytes -= messageBytes;
				pendingSshInputBytes -= messageBytes;
				pendingInputMessages--;
			});
		} catch {
			stopTerminal(say("backend.sshTerminal.connectionClosed"));
		}
	});

	ws.on("close", () => {
		if (stopped || !ownsClaim()) return;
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
		} catch {
			stopTerminal(say("backend.sshTerminal.authFailed"), 1008, true);
			return;
		}
		if (shell.ended) { shell.releaseRegistration(); return; }
	}
	const authorized = await ensureAuthorized(true);
	if (stopped || shell.generation !== generation || ws.readyState !== WebSocket.OPEN) return;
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
	drainTimer = setInterval(() => {
		if (syncQueuedBytes(ws) >= SSH_RESUME_QUEUED_BYTES || !shell.paused || stopped || shell.attachment !== attachment) return;
		if (outputAckEnabled && unackedOutputBytes >= SSH_RESUME_QUEUED_BYTES) {
			// A browser that stopped acknowledging (frozen tab, old client) must not wedge the shell for ever.
			if (Date.now() - lastOutputAckAt < SSH_OUTPUT_ACK_STALL_MS) return;
			unackedOutputBytes = 0;
		}
		setShellPaused(shell, false);
	}, 125);
	drainTimer.unref?.();
	flushEarlyMessages();
	// A buffered end frame can synchronously tear down the shell and release its registration.
	if (stopped || !ownsClaim() || ws.readyState !== WebSocket.OPEN) return;
	if (replay) {
		// The shell is live: hand over what this browser has not seen yet.
		announceShell(replay.from, replay.truncated);
		if (stopped) return;
		resetShellIdle(shell);
		if (replay.data.length > 0) sendOutput(replay.data);
		// A takeover may clear the old pause, but replay can itself fill the new socket.
		if (!stopped && !shouldPause()) setShellPaused(shell, false);
		return;
	}
	connect?.();
}
