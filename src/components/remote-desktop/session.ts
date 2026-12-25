import type { Dispatch, SetStateAction } from "react";

import { api } from "@/lib/http/api-client";
import {
  GUAC_UPSTREAM_ERROR, GUAC_UPSTREAM_NOT_FOUND, GUAC_UPSTREAM_TIMEOUT, GUAC_UPSTREAM_UNAVAILABLE,
  RDP_STATUS_CERTIFICATE, RDP_STATUS_DENIED, RDP_STATUS_GATEWAY_DOWN, RDP_STATUS_GATEWAY_FULL,
  RDP_STATUS_IDLE_LIMIT, RDP_STATUS_TICKET_EXPIRED, RDP_STATUS_TIME_LIMIT,
} from "@/lib/rdp/status";
import { createRdpTunnel, rdpTicketRefusal, rdpWebSocketUrl } from "../rdp-tunnel";
import { attachDesktopKeyboard, type DesktopKeyboardOptions } from "./keyboard";
import { createReconnect } from "./reconnect";
import { attachDesktopViewport, initialDesktopArea, type DesktopViewportOptions } from "./viewport";

/**
 * Guacamole calls a session connected with its first, empty frame, before
 * Windows has answered at all. A desktop that has stood this long is one:
 * only then the attempts are counted anew, or a server that is off would be
 * dialled twice a second for as long as the page is open.
 */
export const STEADY_MS = 10_000;
/** Windows has nothing against the password but refuses the account: locked, disabled or expired (see ./refused-account). */
export const ACCOUNT_REFUSED = "rdp.error.accountRefused";
/**
 * Guacamole status codes for a refused sign-in. After a wrong user name or
 * password another try cannot help, and each counts towards the lock of the
 * account; what becomes of a refused account is the panel's to say.
 */
const LOGIN_REFUSED_ERRORS: Record<number, string> = { 0x0301: "rdp.error.credentials", 0x0303: ACCOUNT_REFUSED, 0x031d: "rdp.error.tooMany" };
/**
 * Statuses for a session Windows ended itself: signed out or disconnected
 * inside Windows (0), taken over by another connection to the same account
 * (0x0209), the idle limit (0x020a), or ended by an administrator or the
 * session time limit (0x020b). Reconnecting would sign the account back in,
 * or take the session back from whoever has it now. The gateway's own idle
 * and session-time limits end a desktop the same way.
 */
const SESSION_ENDED_ERRORS: Record<number, string> = {
  0x0000: "rdp.error.sessionEnded", 0x0209: "rdp.error.sessionConflict", 0x020a: "rdp.error.sessionIdle", 0x020b: "rdp.error.sessionEnded",
  // The platform's own limits (settings → runtime): reconnecting at once would undo them.
  [RDP_STATUS_IDLE_LIMIT]: "rdp.error.idleLimit", [RDP_STATUS_TIME_LIMIT]: "rdp.error.timeLimit",
};
/**
 * Refused for a reason another attempt does not change: no permission for this desktop, or a certificate the node
 * does not trust. Said, and not retried.
 */
const GATEWAY_REFUSED_ERRORS: Record<number, string> = {
  [RDP_STATUS_DENIED]: "rdp.error.notPermitted", [RDP_STATUS_CERTIFICATE]: "rdp.error.certificate",
};
/**
 * Why a desktop could not be reached, by the status the gateway passed on: each with what to check. An
 * established session still reconnects on these (a dropped network comes back); a first connection stops and
 * says why instead of one "connection failed" for all of them.
 */
const CONNECTION_ERRORS: Record<number, string> = {
  [GUAC_UPSTREAM_NOT_FOUND]: "rdp.error.unreachable", [GUAC_UPSTREAM_UNAVAILABLE]: "rdp.error.refused",
  [GUAC_UPSTREAM_TIMEOUT]: "rdp.error.timeout", [GUAC_UPSTREAM_ERROR]: "rdp.error.upstream",
  [RDP_STATUS_TICKET_EXPIRED]: "rdp.error.ticketExpired", [RDP_STATUS_GATEWAY_DOWN]: "rdp.error.gatewayDown",
  [RDP_STATUS_GATEWAY_FULL]: "rdp.error.gatewayFull",
};

export type Phase = "connecting" | "connected" | "reconnecting" | "disconnected";

export type DesktopControls = {
  keyboard: ReturnType<typeof attachDesktopKeyboard>;
  viewport: ReturnType<typeof attachDesktopViewport>;
  showFrames(): void;
};

type SessionOptions = {
  host: HTMLDivElement;
  serverId: string;
  touch: boolean;
  isVisible(): boolean;
  keyboard: DesktopKeyboardOptions;
  viewport: DesktopViewportOptions;
  setControls(controls: DesktopControls | null): void;
  setPhase(phase: Phase): void;
  setReconnectAttempt(attempt: number): void;
  setError: Dispatch<SetStateAction<string | null>>;
  setErrorDetail(detail: string | null): void;
  setLatency(ms: number): void;
  setTouchHint(show: boolean): void;
  onAccountRefused(): void;
};

function createSurface(host: HTMLDivElement, displayElement: HTMLElement) {
  // The browser must not scroll or zoom the page under a finger on the desktop.
  displayElement.style.touchAction = "none";
  // Own a fresh input element per session: Guacamole attaches DOM listeners.
  const surface = document.createElement("div");
  surface.tabIndex = 0;
  surface.setAttribute("role", "application");
  surface.setAttribute("aria-label", host.getAttribute("aria-label") ?? "");
  // Centred: a desktop that does not fill the panel (a fixed resolution, or
  // the moment before Windows takes a new size) sits in the middle. The
  // focus ring is the panel frame's: drawn around the picture, it showed
  // as a blue line along its edge whenever the picture was smaller.
  surface.className = "relative m-auto outline-none";
  surface.style.touchAction = "none";
  surface.appendChild(displayElement);
  // An editable focus target gives native paste, IME and the on-screen
  // keyboard to the browser. The remote display itself must never
  // become an editable DOM subtree.
  const input = document.createElement("textarea");
  input.tabIndex = -1;
  input.setAttribute("aria-label", host.dataset.inputLabel!);
  input.autocomplete = "off";
  input.autocapitalize = "off";
  input.spellcheck = false;
  input.className = "absolute left-0 top-0 h-px w-px resize-none opacity-0";
  surface.appendChild(input);
  // The last picture of a lost connection stays until this one has its own.
  const last = host.firstElementChild;
  if (last) surface.style.cssText += "position: absolute; visibility: hidden;";
  host.append(surface);
  return {
    surface, input,
    show() {
      last?.remove();
      surface.style.position = surface.style.visibility = "";
    },
    /** The connection is lost: what it showed stays as a picture; one that never showed anything goes. */
    freeze() {
      if (surface.style.visibility === "hidden") { surface.remove(); return; }
      surface.toggleAttribute("inert", true);
      surface.setAttribute("aria-hidden", "true");
    },
  };
}

export function startDesktopSession({
  host, serverId, touch, isVisible, keyboard: keyboardOptions, viewport: viewportOptions,
  setControls, setPhase, setReconnectAttempt, setError, setErrorDetail, setLatency, setTouchHint, onAccountRefused,
}: SessionOptions) {
  const abort = new AbortController();
  let disposed = false;
  /** Lets go of the connection. Without `goodbye` it was lost, not ended: the gateway then keeps the desktop. */
  let release: (goodbye?: boolean) => void = () => {};
  let probe = () => {};
  let steadyTimer: ReturnType<typeof setTimeout> | undefined;
  let steady = false;
  let everConnected = false;
  let dropped = false;
  let userStopped = false;
  // The desktop takes the focus when it first connects; an automatic reconnect must not pull it away from
  // whatever the user is typing into meanwhile.
  let focusedOnce = false;
  // Windows refused the account or ended the session: retrying cannot help.
  let finalError = false;
  const cleanup = () => {
    // Closing a tab ends the session and then unmounts it: release once,
    // never write to a tunnel that is already closed.
    if (disposed) return;
    disposed = true;
    clearTimeout(startTimer);
    reconnect.stop();
    abort.abort();
    release(true);
    host.replaceChildren();
  };
  const stop = () => {
    userStopped = true;
    cleanup();
    setPhase("disconnected");
  };

  const reconnect = createReconnect({
    connect: () => { dropped = false; void connect(); },
    onTry: attempt => { setReconnectAttempt(attempt); setPhase("reconnecting"); },
  });
  const retry = () => !disposed && everConnected && !userStopped && !finalError && reconnect.later();
  const wake = () => {
    if (disposed || userStopped || finalError) return;
    if (reconnect.now()) { setError(null); setErrorDetail(null); } else probe();
  };

  const connect = async () => {
    let transientTicketFailure = true;
    try {
      // Ticket refusals use both the HTTP status and the server's localized response.
      const response = await api.post<Response>("/api/auth/rdp-ticket", { serverId }, {
        raw: true,
        credentials: "same-origin",
        cache: "no-store",
        signal: abort.signal,
      });
      transientTicketFailure = response.status >= 500 || response.status === 408 || response.status === 429;
      if (!response.ok) {
        const refusal = await rdpTicketRefusal(response);
        if (!disposed) { setError(refusal.key); setErrorDetail(refusal.detail); }
        throw new Error("ticket");
      }
      const ticket: unknown = await response.json();
      if (!ticket || typeof ticket !== "object" || !("token" in ticket) || typeof ticket.token !== "string" || !("path" in ticket) || ticket.path !== "/rdp") throw new Error("ticket");
      const G = (await import("guacamole-common-js")).default;
      if (disposed) return;
      dropped = false;
      const startArea = initialDesktopArea(host, viewportOptions.getResolution());
      const tunnel = createRdpTunnel(G, rdpWebSocketUrl(window.location, startArea), ms => { if (!disposed) setLatency(ms); }, isVisible);
      const client = new G.Client(tunnel);
      const display = client.getDisplay();
      const { surface, input, show, freeze } = createSurface(host, display.getElement());
      const keyboard = attachDesktopKeyboard({
        G, client, surface, input, touch,
        isActive: () => !disposed && isVisible(),
        resetPointer: () => viewport.reset(),
        resize: () => viewport.resize(),
      }, keyboardOptions);
      const viewport = attachDesktopViewport({ G, client, display, host, surface, touch, keyboard }, viewportOptions);
      setControls({ keyboard, viewport, showFrames: () => tunnel.releaseSync() });
      probe = () => tunnel.probe();
      release = (goodbye = false) => {
        release = () => {};
        probe = () => {};
        clearTimeout(steadyTimer);
        keyboard.reset();
        viewport.dispose();
        keyboard.dispose();
        client.onerror = client.onstatechange = null;
        tunnel.onerror = tunnel.onstatechange = null;
        setControls(null);
        // The client says "disconnect" on a tunnel that is still open, which ends the desktop itself.
        if (!goodbye) tunnel.disconnect();
        client.disconnect();
      };

      const drop = () => {
        if (disposed || dropped) return;
        dropped = true;
        release();
        freeze();
        // Only an established session auto-reconnects — a failed first
        // connect must leave its error message on screen, not loop.
        if (retry()) return;
        host.replaceChildren();
        setPhase("disconnected");
        if (!userStopped && everConnected) setError(previous => previous ?? "rdp.error.connection");
      };
      const failed = (status?: { code?: number }) => {
        if (disposed) return;
        const code = status?.code;
        const final = code === undefined ? undefined : LOGIN_REFUSED_ERRORS[code] ?? SESSION_ENDED_ERRORS[code] ?? GATEWAY_REFUSED_ERRORS[code];
        // Unreachable, timed out, gateway down or full: said with what to check, still worth another try.
        const described = code === undefined ? undefined : CONNECTION_ERRORS[code];
        if (final) {
          // Windows answered (the session is "ready" first): say why, do not retry.
          finalError = true;
          setError(final);
          if (final === ACCOUNT_REFUSED) onAccountRefused();
        } else if (described) {
          // Kept while reconnecting: if the attempts run out, this is what the page says.
          setError(described);
        }
        setErrorDetail(null);
        // A first connection that never became a desktop says why it failed, instead of trying on and on.
        if (everConnected && (steady || !described)) drop();
        else { setError(final ?? described ?? "rdp.error.connection"); setPhase("disconnected"); cleanup(); }
      };
      client.onerror = failed;
      tunnel.onerror = failed;
      tunnel.onstatechange = state => {
        if (disposed) return;
        // The bridge only delivers the UUID after guacd reports the RDP
        // session ready, so OPEN is the earliest safe reconnect point.
        if (state === G.Tunnel.State.OPEN) everConnected = true;
        else if (state === G.Tunnel.State.CLOSED) drop();
      };
      client.onstatechange = state => {
        if (disposed) return;
        if (state === 3) {
          show();
          setPhase("connected"); setError(null); setErrorDetail(null);
          clearTimeout(steadyTimer);
          steadyTimer = setTimeout(() => { steady = true; reconnect.countAnew(); }, STEADY_MS);
          viewport.resize();
          viewport.confirmSize();
          if (touch) {
            viewport.centerPointer();
            // The desktop has the focus (a hardware keyboard types into it); the on-screen keyboard is the button's.
            if (isVisible() && !focusedOnce) surface.focus({ preventScroll: true });
            setTouchHint(true);
          } else if (isVisible() && !focusedOnce) {
            keyboard.focus();
          }
          focusedOnce = true;
        }
        if (state === 5) drop();
      };
      client.connect(ticket.token);
    } catch {
      if (transientTicketFailure && retry()) return;
      if (!disposed && reconnect.gaveUp()) { host.replaceChildren(); setError(previous => previous ?? "rdp.error.connection"); setPhase("disconnected"); return; }
      if (!disposed) {
        setError(previous => previous ?? "rdp.error.connection");
        setPhase("disconnected"); cleanup();
      }
    }
  };

  // One tick later: a mount undone at once (React's development double
  // mount) must not fetch a ticket and open a session of its own.
  const startTimer = setTimeout(() => void connect(), 0);
  return {
    stop,
    dispose: cleanup,
    /** Somebody looks at the page again, or the network is back: no waiting for the next try. */
    wake,
  };
}
