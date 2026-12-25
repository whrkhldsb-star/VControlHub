import { decodeBase64Bytes } from "@/components/ssh-terminal-codec";
import { createSshTerminalInputSender } from "@/components/ssh-terminal-input";

/** Rendered output is acknowledged in batches: at this many bytes, or after this long. */
const OUTPUT_ACK_FLUSH_BYTES = 32 * 1024;
const OUTPUT_ACK_FLUSH_MS = 50;
export const SSH_HEARTBEAT_INTERVAL_MS = 15_000;
export const SSH_HEARTBEAT_TIMEOUT_MS = 12_000;
/** Close code of a socket whose shell another connection continued (see ssh-ws-proxy). */
export const SSH_CLOSE_REPLACED = 4001;
/** "Try again later": the gateway refused for capacity (or a resume in progress). */
export const SSH_CLOSE_TRY_AGAIN_LATER = 1013;
const SOCKET_OPEN = 1;

export type GatewayMessage = {
  type?: unknown;
  data?: unknown;
  id?: unknown;
  inputAck?: unknown;
  heartbeat?: unknown;
  resumeId?: unknown;
  resumed?: unknown;
  keepAliveMs?: unknown;
  offset?: unknown;
  replayTruncated?: unknown;
  reason?: unknown;
  fatal?: unknown;
};

export type TerminalEnding = {
  status: "error" | "closed";
  message: string;
  waitingForUser: boolean;
};

export type SocketEvents = {
  connected(): void;
  ending(ending: TerminalEnding): void;
  closed(ending: TerminalEnding): void;
  timeout(): void;
};

type SocketOptions = {
  terminal: { readonly cols: number; readonly rows: number };
  fitGrid: () => void;
  onInputOverflow: () => void;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  t: (key: string) => string;
};

type Shell = {
  output(bytes: Uint8Array, rendered: () => void): void;
  session(message: GatewayMessage): void;
  forget(): void;
};

function createHeartbeat(ws: WebSocket, options: SocketOptions, timeout: () => void) {
  let interval: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let sequence = 0;

  function sawGateway() {
    clearTimeout(deadline);
    deadline = undefined;
  }

  function probe() {
    if (!interval || ws.readyState !== SOCKET_OPEN || deadline) return;
    try { ws.send(JSON.stringify({ type: "ping", id: ++sequence })); } catch { return; }
    deadline = setTimeout(timeout, options.heartbeatTimeoutMs ?? SSH_HEARTBEAT_TIMEOUT_MS);
  }

  return {
    probe,
    sawGateway,
    start() {
      interval ??= setInterval(probe, options.heartbeatIntervalMs ?? SSH_HEARTBEAT_INTERVAL_MS);
    },
    stop() {
      clearInterval(interval);
      interval = undefined;
      sawGateway();
    },
  };
}

export type TerminalSocket = ReturnType<typeof createTerminalSocket>;

/** Per-attempt resources. No queued input or rendered-output acknowledgement crosses sockets. */
export function createTerminalSocket(ws: WebSocket, options: SocketOptions, events: SocketEvents, shell: Shell) {
  const { terminal, t } = options;
  const sender = createSshTerminalInputSender(ws, options.onInputOverflow);
  const heartbeat = createHeartbeat(ws, options, events.timeout);
  let disposed = false;
  let opened = false;
  let ending: TerminalEnding | null = null;
  let pendingOutputAck = 0;
  let outputAckTimer: ReturnType<typeof setTimeout> | undefined;

  function flushOutputAck() {
    clearTimeout(outputAckTimer);
    outputAckTimer = undefined;
    if (disposed || ws.readyState !== SOCKET_OPEN) return;
    ws.send(JSON.stringify({ type: "output-ack", bytes: pendingOutputAck }));
    pendingOutputAck = 0;
  }

  function acknowledgeOutput(bytes: number) {
    if (disposed) return;
    pendingOutputAck += bytes;
    if (pendingOutputAck >= OUTPUT_ACK_FLUSH_BYTES) flushOutputAck();
    else outputAckTimer ??= setTimeout(flushOutputAck, OUTPUT_ACK_FLUSH_MS);
  }

  function resize() {
    if (ws.readyState !== SOCKET_OPEN) return;
    ws.send(JSON.stringify({ type: "resize", cols: terminal.cols, rows: terminal.rows }));
  }

  function announceEnding(msg: GatewayMessage) {
    const failed = msg.type === "error";
    const exited = !failed && (msg.reason === "exit" || msg.reason === "idle");
    if (exited) shell.forget();
    const message = typeof msg.data === "string" && msg.data
      ? msg.data : t(failed ? "sshTerminalModal.errUnknown" : "sshTerminalModal.errClosed");
    ending = {
      status: failed ? "error" : "closed",
      message,
      waitingForUser: Boolean(ending?.waitingForUser) || (failed ? msg.fatal === true : exited || msg.reason === "replaced"),
    };
    heartbeat.stop();
    events.ending(ending);
  }

  ws.onopen = () => {
    if (disposed) return;
    opened = true;
    // The gateway remembers the grid while it starts the shell.
    resize();
  };

  ws.onmessage = (event) => {
    if (disposed) return;
    heartbeat.sawGateway();
    let msg: GatewayMessage;
    try { msg = JSON.parse(String(event.data)) as GatewayMessage; } catch { return; }
    switch (msg?.type) {
      case "output":
        if (typeof msg.data === "string" && msg.data) {
          const bytes = decodeBase64Bytes(msg.data);
          shell.output(bytes, () => acknowledgeOutput(bytes.length));
        }
        break;
      case "connected":
        sender.connected(msg.inputAck === true);
        // Advertise flow control before the first output arrives.
        flushOutputAck();
        options.fitGrid();
        resize();
        if (msg.heartbeat === true) heartbeat.start();
        events.connected();
        break;
      case "session":
        shell.session(msg);
        break;
      case "input-ack":
        sender.acknowledge(msg.id);
        break;
      case "error":
      case "closed":
        announceEnding(msg);
        break;
    }
  };

  ws.onclose = (event) => {
    if (disposed) return;
    if (event?.code === SSH_CLOSE_REPLACED) {
      const reason = ending ?? { status: "closed", message: t("sshTerminalModal.errReplaced") };
      events.closed({ ...reason, waitingForUser: true });
      return;
    }
    const busy = event?.code === SSH_CLOSE_TRY_AGAIN_LATER;
    const fallback = busy ? "shell.terminal.gatewayBusy"
      : opened ? "sshTerminalModal.errDisconnected" : "sshTerminalModal.errConnectionFailed";
    events.closed(ending ?? {
      status: busy || !opened ? "error" : "closed",
      message: t(fallback),
      waitingForUser: false,
    });
  };

  // The close event carries the reason and decides whether to retry.
  ws.onerror = () => undefined;

  return {
    send: sender.enqueue,
    resize,
    probe: heartbeat.probe,
    end() {
      if (ws.readyState !== SOCKET_OPEN) return;
      try { ws.send(JSON.stringify({ type: "end" })); } catch { /* closing anyway */ }
    },
    dispose() {
      disposed = true;
      heartbeat.stop();
      clearTimeout(outputAckTimer);
      sender.dispose();
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      if (ws.readyState !== WebSocket.CLOSED) {
        try { ws.close(); } catch { /* already closed */ }
      }
    },
  };
}
