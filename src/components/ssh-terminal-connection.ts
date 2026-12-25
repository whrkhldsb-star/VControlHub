import { createMouseEchoGuard, MOUSE_TRACKING_OFF, resetTerminalModes, type TerminalBufferType } from "@/components/ssh-terminal-modes";
import { buildSshWebSocketUrl } from "@/components/ssh-terminal-url";
import { createTerminalLifecycle, type SshConnectionState } from "./ssh-terminal-lifecycle";
import { createTerminalSocket, type GatewayMessage } from "./ssh-terminal-socket";

export { SSH_RECONNECT_DELAYS_MS, SSH_RECONNECT_WINDOW_MS, type SshConnectionState } from "./ssh-terminal-lifecycle";
export {
  SSH_HEARTBEAT_INTERVAL_MS, SSH_HEARTBEAT_TIMEOUT_MS, SSH_CLOSE_REPLACED, SSH_CLOSE_TRY_AGAIN_LATER,
} from "./ssh-terminal-socket";

type ConnectionTerminal = {
  readonly cols: number;
  readonly rows: number;
  readonly buffer: { readonly active: { readonly type: TerminalBufferType } };
  readonly modes?: { readonly mouseTrackingMode: string };
  write(data: string | Uint8Array, callback?: () => void): void;
};

export type SshSessionInfo = {
  /** The gateway continued an existing shell (after a drop, or after a page reload). */
  resumed: boolean;
  /** There was a shell before this one: this terminal had shown it, or a reloaded page asked to go on with it. */
  afterReconnect: boolean;
  /** How long the gateway keeps this shell after a drop; 0 when it does not. */
  keepAliveMs: number;
  /** More output arrived than the gateway keeps; only its end was replayed. */
  replayTruncated: boolean;
};

/** Where the resumable shell's id survives a page reload (null clears it). */
export type SshResumeStore = {
  load(): string | null;
  save(id: string | null): void;
};

export type SshTerminalConnectionOptions = {
  serverId: string;
  terminal: ConnectionTerminal;
  /** Size the xterm grid to its surface; the connection reports the result to the PTY. */
  fitGrid: () => void;
  keepAlive: () => boolean;
  fetchHandshakeToken: () => Promise<string>;
  location: { protocol: string; host: string };
  t: (key: string) => string;
  onState: (state: SshConnectionState) => void;
  onSession: (info: SshSessionInfo) => void;
  onInputOverflow: () => void;
  /** Mouse tracking was left on with no program to read it, and has been switched off. */
  onStrayMouseTracking?: () => void;
  resumeStore?: SshResumeStore;
  createSocket?: (url: string) => WebSocket;
  now?: () => number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
};

export type SshTerminalConnection = {
  start(): void;
  /** User-initiated: try again now, with a fresh retry window. */
  reconnect(): void;
  /** The page became visible or the network came back: retry or check the socket now. */
  wake(): void;
  /** Queue keystrokes or a paste for the shell; false when not accepted. */
  send(data: string): boolean;
  /** Report the current grid size to the PTY. */
  resize(): void;
  /** The user closed the terminal: end the shell instead of keeping it for a reconnect. */
  end(): void;
  dispose(): void;
};

/** Resume state belongs to the terminal and persists across socket replacements. */
function createShell(options: SshTerminalConnectionOptions) {
  const { terminal, t } = options;
  const mouseEcho = createMouseEchoGuard(options.now ?? Date.now);
  let resumeId: string | null = null;
  try { resumeId = options.resumeStore?.load() ?? null; } catch { resumeId = null; }
  /** Bytes of the current shell's output this terminal has (an absolute offset). */
  let receivedBytes = 0;
  let shownShell = false;
  /** This attempt asks the gateway to go on with an earlier shell. */
  let resuming = false;

  const rememberShell = (id: string | null) => {
    resumeId = id;
    try { options.resumeStore?.save(id); } catch { /* storage unavailable: resume within this page only */ }
  };

  function session(msg: GatewayMessage) {
    rememberShell(typeof msg.resumeId === "string" ? msg.resumeId : null);
    const resumed = msg.resumed === true;
    // Where the output that follows starts in this shell's output.
    receivedBytes = Number.isSafeInteger(msg.offset) && Number(msg.offset) >= 0 ? Number(msg.offset) : 0;
    if (shownShell && !resumed) {
      resetTerminalModes(terminal);
      terminal.write(`\r\n\u001b[2m${t("sshTerminalModal.sessionFreshLine")}\u001b[0m\r\n`);
    }
    options.onSession({
      resumed,
      afterReconnect: shownShell || resuming,
      keepAliveMs: Number.isFinite(msg.keepAliveMs) ? Number(msg.keepAliveMs) : 0,
      replayTruncated: msg.replayTruncated === true,
    });
    shownShell = true;
  }

  function output(bytes: Uint8Array, rendered: () => void) {
    receivedBytes += bytes.length;
    terminal.write(bytes, rendered);
    if ((terminal.modes?.mouseTrackingMode ?? "none") !== "none" && mouseEcho.echoed(bytes)) {
      terminal.write(MOUSE_TRACKING_OFF);
      options.onStrayMouseTracking?.();
    }
  }

  function url(token: string) {
    const keepAlive = options.keepAlive();
    resuming = keepAlive && resumeId !== null;
    return buildSshWebSocketUrl({
      pageProtocol: options.location.protocol,
      host: options.location.host,
      serverId: options.serverId,
      handshakeToken: token,
      keepAlive,
      resumeId: resuming ? resumeId : null,
      resumeOffset: resuming ? receivedBytes : null,
    });
  }

  return { session, output, url, input: mouseEcho.input, forget: () => rememberShell(null) };
}

/**
 * One terminal's connection to the SSH gateway, independent of React.
 *
 * The xterm instance outlives every connection. Each attempt fetches a fresh
 * handshake token and, when keep-alive is on and the gateway announced a
 * resumable shell, asks to continue that shell from the last output byte this
 * terminal received (`offset`), so nothing is lost or shown twice.
 *
 * - A drop is retried automatically: after 1, 2, 4, 8 s and then every 15 s,
 *   for up to SSH_RECONNECT_WINDOW_MS from the first failure (a deploy that
 *   restarts the gateway fits well within it). A page that becomes visible
 *   again or a network that comes back retries at once (`wake`).
 * - A socket can die without closing (a silent network drop, a sleeping
 *   laptop, a CDN losing the connection): the browser would show a frozen
 *   terminal for minutes. When the gateway supports it, the terminal pings
 *   it and treats SSH_HEARTBEAT_TIMEOUT_MS without any answer as a drop —
 *   the reconnect then takes the shell over from the dead socket.
 * - A shell that ended on purpose (`exit`, the idle timeout), a shell another
 *   window took over, and a refusal that a retry cannot change (permissions,
 *   origin, an expired login) wait for the user instead.
 * - When an attempt lands on a NEW shell in a terminal that already showed
 *   one, the terminal's modes are reset first (see ssh-terminal-modes): the
 *   previous program's mouse tracking or alternate screen must not apply to
 *   the new shell. A resumed shell keeps them — its program is still running.
 * - With a `resumeStore` (the page's session storage), a reloaded page
 *   continues the shell too; closing the terminal on purpose (`end`) ends it.
 * - Mouse tracking that outlived its program (see createMouseEchoGuard) is
 *   switched off as soon as the shell echoes a mouse report as text.
 * - Input is ordered and bounded by createSshTerminalInputSender and never
 *   carried over into another connection.
 */
export function createSshTerminalConnection(options: SshTerminalConnectionOptions): SshTerminalConnection {
  const createSocket = options.createSocket ?? ((url: string) => new WebSocket(url));
  const shell = createShell(options);
  const lifecycle = createTerminalLifecycle(options, (token, events) => {
    const socket = createSocket(shell.url(token));
    return createTerminalSocket(socket, options, events, shell);
  }, shell.forget);

  return {
    ...lifecycle,
    send(data: string) {
      shell.input(data);
      return lifecycle.send(data);
    },
  };
}
