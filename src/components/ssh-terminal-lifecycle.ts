import type { TerminalStatus } from "@/components/ssh-terminal-types";
import { ApiError } from "@/lib/http/api-client-error";
import { wsOriginGuidance } from "@/lib/auth/ws-origin";
import type { SocketEvents, TerminalSocket, TerminalEnding } from "./ssh-terminal-socket";

export const SSH_RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
export const SSH_RECONNECT_WINDOW_MS = 3 * 60_000;

export type SshConnectionState = {
  status: TerminalStatus;
  /** Why the connection is not up; empty while connecting or connected. */
  message: string;
  /** When the next automatic attempt starts; null when none is scheduled. */
  retryAt: number | null;
  /** Ended on purpose or refused for good: only the user starts the next attempt. */
  waitingForUser: boolean;
};

// The state owns the resources that must be retired on the next transition.
// Each authentication also has its own identity, so late tokens cannot open a socket.
type ConnectionPhase =
  | { phase: "idle" | "exhausted" | "waitingForUser" | "disposed" }
  | { phase: "authenticating" }
  | { phase: "opening" | "connected" | "closing"; socket: TerminalSocket }
  | { phase: "backoff"; timer: ReturnType<typeof setTimeout> };

type LifecycleOptions = {
  now?: () => number;
  t: (key: string) => string;
  fetchHandshakeToken: () => Promise<string>;
  onState: (state: SshConnectionState) => void;
};

export function createTerminalLifecycle(
  options: LifecycleOptions,
  open: (token: string, events: SocketEvents) => TerminalSocket,
  forgetShell: () => void,
) {
  const { t, onState } = options;
  const now = options.now ?? Date.now;
  let state: ConnectionPhase = { phase: "idle" };
  let retryIndex = 0;
  let outageStartedAt: number | null = null;

  function transition(next: ConnectionPhase) {
    const previous = state;
    state = next;
    if (previous.phase === "backoff") clearTimeout(previous.timer);
    if ("socket" in previous && (!("socket" in next) || previous.socket !== next.socket)) {
      previous.socket.dispose();
    }
  }

  function resetBackoff() {
    retryIndex = 0;
    outageStartedAt = null;
  }

  function settle({ status, message, waitingForUser }: TerminalEnding) {
    const time = now();
    outageStartedAt ??= time;
    let retryAt: number | null = null;
    if (waitingForUser) {
      transition({ phase: "waitingForUser" });
    } else if (time - outageStartedAt >= SSH_RECONNECT_WINDOW_MS) {
      transition({ phase: "exhausted" });
    } else {
      const delay = SSH_RECONNECT_DELAYS_MS[Math.min(retryIndex, SSH_RECONNECT_DELAYS_MS.length - 1)]!;
      retryIndex++;
      retryAt = time + delay;
      transition({ phase: "backoff", timer: setTimeout(() => void attempt(), delay) });
    }
    onState({ status, message, retryAt, waitingForUser });
  }

  const events: SocketEvents = {
    connected() {
      if (state.phase !== "opening") return;
      transition({ phase: "connected", socket: state.socket });
      resetBackoff();
      onState({ status: "connected", message: "", retryAt: null, waitingForUser: false });
    },
    ending({ status, message }) {
      if (!("socket" in state)) return;
      transition({ phase: "closing", socket: state.socket });
      onState({ status, message, retryAt: null, waitingForUser: false });
    },
    closed: settle,
    timeout() {
      if (state.phase === "connected") reconnect();
    },
  };

  async function attempt() {
    if (state.phase === "disposed") return;
    const request = { phase: "authenticating" } as const;
    transition(request);
    onState({ status: "connecting", message: "", retryAt: null, waitingForUser: false });
    let token: string;
    try {
      token = await options.fetchHandshakeToken();
    } catch (error) {
      if (state !== request) return;
      const failure = error instanceof ApiError ? error : null;
      const gatewayMissing = failure?.code === "SSH_GATEWAY_NOT_CONFIGURED";
      const expired = failure?.status === 401;
      const guidance = failure && wsOriginGuidance(failure.status, failure.body);
      const message = gatewayMissing ? t("sshTerminalModal.gatewayMissing")
        : expired ? t("sshTerminalModal.sessionExpired")
        : guidance ?? t("sshTerminalModal.errTokenFetchFailed");
      settle({ status: "error", message, waitingForUser: gatewayMissing || expired || failure?.status === 403 });
      return;
    }
    if (state !== request) return;
    if (!token) {
      settle({ status: "error", message: t("sshTerminalModal.errTokenEmpty"), waitingForUser: true });
      return;
    }
    try {
      transition({ phase: "opening", socket: open(token, events) });
    } catch {
      settle({ status: "error", message: t("sshTerminalModal.errConnectionFailed"), waitingForUser: false });
    }
  }

  function reconnect() {
    resetBackoff();
    void attempt();
  }

  return {
    start() {
      if (state.phase === "idle") void attempt();
    },
    reconnect,
    wake() {
      if (state.phase === "connected") state.socket.probe();
      else if (state.phase === "backoff" || state.phase === "exhausted") reconnect();
    },
    send(data: string) {
      return "socket" in state && state.socket.send(data);
    },
    resize() {
      if ("socket" in state) state.socket.resize();
    },
    end() {
      if (state.phase === "disposed") return;
      if ("socket" in state) state.socket.end();
      forgetShell();
      transition({ phase: "disposed" });
    },
    dispose() {
      transition({ phase: "disposed" });
    },
  };
}
