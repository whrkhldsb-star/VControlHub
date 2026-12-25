import { WebSocket } from "ws";
import { closeSocket } from "@/lib/ws/close-socket";
import { sendSshFrame, SSH_MAX_MESSAGE_BYTES, syncQueuedBytes } from "./frames";
import { endShellSession, resetShellIdle, setShellPaused, type ShellAttachment, type ShellSession } from "./shells";

/** The attached socket is backed up: pause the shell's output until it drains. */
const SSH_PAUSE_QUEUED_BYTES = 1024 * 1024;
const SSH_RESUME_QUEUED_BYTES = 256 * 1024;
/** No `output-ack` for this long while paused: assume the acks are lost and let the shell go on. */
const SSH_OUTPUT_ACK_STALL_MS = 30_000;
/** The browser probes once per heartbeat interval; a client pinging faster than this is not a browser. */
const SSH_MAX_PINGS_PER_SECOND = 20;
let pendingSshInputBytes = 0;

type FrameContext = {
  ws: WebSocket;
  shell: ShellSession;
  isStopped: () => boolean;
  dropConnection: (code: number) => void;
};

export function terminalOutput({ ws, shell, isStopped, dropConnection }: FrameContext) {
  // Browsers opting into output-ack also bound xterm's outstanding parser work.
  let outputAckEnabled = false;
  let unackedOutputBytes = 0;
  let lastOutputAckAt = 0;
  const shouldPause = () => ws.bufferedAmount > SSH_PAUSE_QUEUED_BYTES || (outputAckEnabled && unackedOutputBytes > SSH_PAUSE_QUEUED_BYTES);
  const reply = (message: Record<string, unknown>) => {
    if (!isStopped()) sendSshFrame(ws, message, dropConnection);
  };
  const sendOutput = (data: Buffer) => {
    if (isStopped() || ws.readyState !== WebSocket.OPEN) return;
    reply({ type: "output", data: data.toString("base64") });
    if (isStopped()) return;
    if (outputAckEnabled) unackedOutputBytes += data.length;
    if (shouldPause()) setShellPaused(shell, true);
  };
  function acknowledge(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid output ack");
    outputAckEnabled = true;
    lastOutputAckAt = Date.now();
    unackedOutputBytes = Math.max(0, unackedOutputBytes - bytes);
  }
  function startDrain(attachment: ShellAttachment) {
    const timer = setInterval(() => {
      if (syncQueuedBytes(ws) >= SSH_RESUME_QUEUED_BYTES || !shell.paused || isStopped() || shell.attachment !== attachment) return;
      if (outputAckEnabled && unackedOutputBytes >= SSH_RESUME_QUEUED_BYTES) {
        // A browser that stopped acknowledging (frozen tab, old client) must not wedge the shell for ever.
        if (Date.now() - lastOutputAckAt < SSH_OUTPUT_ACK_STALL_MS) return;
        unackedOutputBytes = 0;
      }
      setShellPaused(shell, false);
    }, 125);
    timer.unref?.();
    return timer;
  }
  return { shouldPause, reply, sendOutput, acknowledge, startDrain };
}

type InputContext = {
  attachment: ShellAttachment;
  shell: ShellSession;
  isCurrent: () => boolean;
  ensureAuthorized: () => Promise<boolean>;
  releaseAttachment: () => void;
  reject: (code?: number) => void;
  output: ReturnType<typeof terminalOutput>;
};

export function bindTerminalInput(context: InputContext) {
  const { attachment, shell, isCurrent, ensureAuthorized, releaseAttachment, reject, output } = context;
  const { ws } = attachment;
  const { reply } = output;
  let pendingInputBytes = 0;
  let pendingInputMessages = 0;
  let pingWindowStart = 0;
  let pingsInWindow = 0;
  ws.on("message", (raw, binary) => {
    if (!isCurrent()) return;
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
        output.acknowledge(msg.bytes);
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
        if (!allowed || !isCurrent()) return;
        if (msg.type === "resize") shell.window = { rows: msg.rows, cols: msg.cols };
        const sshStream = shell.stream;
        if (!sshStream) return;
        resetShellIdle(shell);
        if (msg.type === "input") {
          if (sshStream.writableLength > 1024 * 1024) { reject(1013); return; }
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
      }).catch(() => reject()).finally(() => {
        pendingInputBytes -= messageBytes;
        pendingSshInputBytes -= messageBytes;
        pendingInputMessages--;
      });
    } catch {
      reject();
    }
  });
}
