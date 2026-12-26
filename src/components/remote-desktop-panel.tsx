"use client";

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";

import { RdpExtraKeys } from "@/components/rdp-extra-keys";
import { RdpPanControl } from "@/components/rdp-pan-control";
import { REMOTE_DESKTOP_RESOLUTIONS, RemoteDesktopToolbar, type RemoteDesktopInputMethod, type RemoteDesktopResolution, type RemoteDesktopTouchMode } from "@/components/ssh-terminal-chrome";
import type { TerminalStatus } from "@/components/ssh-terminal-types";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ModifierStates } from "@/lib/rdp/sticky-modifiers";
import { cn } from "@/lib/ui/cn";
import { isTouchScreen } from "@/lib/ui/pointer";
import { clockTime } from "./remote-desktop/clock";
import { RefusedAccount, type AccountRefusal } from "./remote-desktop/refused-account";
import { ACCOUNT_REFUSED, STEADY_MS, startDesktopSession, type DesktopControls, type Phase } from "./remote-desktop/session";

/** How long the long-press ring stays on screen. */
const HOLD_RING_MS = 600;
/** Where this browser remembers which input method types into remote desktops. */
const INPUT_METHOD_KEY = "vch.rdp.inputMethod";
/** Per server: `vch.rdp.resolution.<serverId>`. */
const RESOLUTION_KEY = "vch.rdp.resolution";
/** How long the touch gesture hint stays up. */
const TOUCH_HINT_MS = 6000;
const NO_MODIFIERS: ModifierStates = { ctrl: "off", alt: "off", shift: "off", win: "off" };

function storedResolution(serverId: string): RemoteDesktopResolution {
  try {
    const value = window.localStorage.getItem(`${RESOLUTION_KEY}.${serverId}`) ?? "";
    return (REMOTE_DESKTOP_RESOLUTIONS as readonly string[]).includes(value) ? (value as RemoteDesktopResolution) : "auto";
  } catch {
    return "auto";
  }
}

function storedInputMethod(): RemoteDesktopInputMethod {
  try {
    return window.localStorage.getItem(INPUT_METHOD_KEY) === "local" ? "local" : "remote";
  } catch {
    return "remote";
  }
}

export type RemoteDesktopPanelHandle = {
  /** The user closed this tab: end the RDP session. */
  endSession(): void;
};

export type RemoteDesktopPanelProps = {
  ref?: Ref<RemoteDesktopPanelHandle>;
  serverId: string;
  serverName: string;
  host: string;
  /** When false, the panel is hidden via CSS but keeps its session alive. */
  visible: boolean;
  onClose: () => void;
  onStatusChange?: (status: TerminalStatus) => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
};

function useRemoteDesktopSession({ ref, serverId, visible, onStatusChange, fullscreen = false }: RemoteDesktopPanelProps) {
  const { t } = useI18n();
  const container = useRef<HTMLDivElement>(null);
  const stop = useRef<() => void>(() => {});
  const wake = useRef<() => void>(() => {});
  const desktop = useRef<DesktopControls | null>(null);
  // An SSH tab connects when it opens; so does this one.
  const [attempt, setAttempt] = useState(1);
  const [phase, setPhase] = useState<Phase>("connecting");
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // The ticket API's own sentence for a refusal, already in the page's language; shown instead of the key's.
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  // Windows refused the account since the desktop was last shown.
  const [refusal, setRefusal] = useState<AccountRefusal | null>(null);
  const [clipboardError, setClipboardError] = useState<string | null>(null);
  const [resolution, setResolution] = useState<RemoteDesktopResolution>(() => storedResolution(serverId));
  const resolutionRef = useRef<RemoteDesktopResolution>(resolution);
  const [touch] = useState(isTouchScreen);
  const [touchMode, setTouchMode] = useState<RemoteDesktopTouchMode>("touchpad");
  const touchModeRef = useRef<RemoteDesktopTouchMode>(touchMode);
  const [touchHint, setTouchHint] = useState(false);
  // The on-screen keyboard, raised and lowered by its button only, and the sticky Ctrl/Alt/Shift/Win above it.
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [modifierStates, setModifierStates] = useState<ModifierStates>(NO_MODIFIERS);
  // The picture is zoomed in (pinch) or part of it is covered by the keyboard: the pan control appears.
  const [canPan, setCanPan] = useState(false);
  // A long press registered: a ring grows where the finger is.
  const [holdRing, setHoldRing] = useState<{ x: number; y: number; id: number } | null>(null);
  // A touch screen has only the local input method: its on-screen keyboard.
  const [inputMethod, setInputMethod] = useState<RemoteDesktopInputMethod>(() => (touch ? "local" : storedInputMethod()));
  const inputMethodRef = useRef<RemoteDesktopInputMethod>(inputMethod);
  const [connectedFor, setConnectedFor] = useState(0);
  // Browser-to-hub round trip, from the tunnel's own keep-alive pings.
  const [latency, setLatency] = useState<number | null>(null);
  const visibleRef = useRef(visible);
  const clipboardGeneration = useRef(0);
  useLayoutEffect(() => {
    visibleRef.current = visible;
    const invalidate = () => { clipboardGeneration.current++; };
    window.addEventListener("blur", invalidate);
    document.addEventListener("visibilitychange", invalidate);
    return () => {
      invalidate();
      window.removeEventListener("blur", invalidate);
      document.removeEventListener("visibilitychange", invalidate);
    };
  }, [visible]);
  const connected = phase === "connected";

  const status: TerminalStatus = connected
    ? "connected"
    : phase === "connecting" || phase === "reconnecting"
      ? "connecting"
      : error ? "error" : "closed";
  useEffect(() => {
    onStatusChange?.(status);
  }, [status, onStatusChange]);

  useImperativeHandle(ref, () => ({ endSession: () => stop.current() }), []);

  useEffect(() => {
    if (!attempt || !container.current) return;
    const session = startDesktopSession({
      host: container.current,
      serverId,
      touch,
      isVisible: () => visibleRef.current,
      setControls: controls => { desktop.current = controls; },
      setPhase, setReconnectAttempt, setError, setErrorDetail, setLatency, setTouchHint,
      onAccountRefused: () => setRefusal(earlier => ({ since: earlier?.since ?? Date.now(), count: (earlier?.count ?? 0) + 1 })),
      keyboard: {
        localInput: () => touch || inputMethodRef.current === "local",
        clipboardGeneration: () => clipboardGeneration.current,
        setKeyboardOpen, setModifierStates, setClipboardError,
      },
      viewport: {
        getResolution: () => resolutionRef.current,
        getTouchMode: () => touchModeRef.current,
        setCanPan,
        onHold: (x, y) => setHoldRing(ring => ({ x, y, id: (ring?.id ?? 0) + 1 })),
      },
    });
    stop.current = session.stop;
    wake.current = session.wake;
    return session.dispose;
  }, [attempt, serverId, touch]);

  // A phone coming back from its lock screen, or a laptop whose network is back, is in the desktop again at once.
  useEffect(() => {
    const look = () => { if (document.visibilityState === "visible") wake.current(); };
    window.addEventListener("online", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      window.removeEventListener("online", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, []);

  // A resolution change never reconnects: the live desktop is resized and fitted.
  useEffect(() => {
    resolutionRef.current = resolution;
    desktop.current?.viewport.applyResolution();
  }, [resolution]);

  useEffect(() => {
    touchModeRef.current = touchMode;
    desktop.current?.viewport.applyTouchMode();
    // A drag begun in the other mode must not go on in this one.
    desktop.current?.viewport.cancelTouch();
  }, [touchMode]);

  useEffect(() => {
    inputMethodRef.current = inputMethod;
    desktop.current?.keyboard.applyInputMethod();
  }, [inputMethod]);

  const changeResolution = (next: RemoteDesktopResolution) => {
    setResolution(next);
    try {
      window.localStorage.setItem(`${RESOLUTION_KEY}.${serverId}`, next);
    } catch {
      // Not remembered (private window or blocked storage); this tab still switches.
    }
  };

  const toggleInputMethod = () => {
    const next: RemoteDesktopInputMethod = inputMethod === "remote" ? "local" : "remote";
    setInputMethod(next);
    try {
      window.localStorage.setItem(INPUT_METHOD_KEY, next);
    } catch {
      // Not remembered (private window or blocked storage); this tab still switches.
    }
  };

  // A tab shown again (or the window resized while it was hidden) is fitted now.
  useEffect(() => {
    // A hidden tab lets go of what it holds: a modifier held while switching tabs stayed down on the remote side.
    if (!visible) { desktop.current?.keyboard.reset(); return; }
    desktop.current?.viewport.resize();
    desktop.current?.showFrames();
  }, [visible, fullscreen]);

  useEffect(() => {
    if (!holdRing) return;
    const timer = setTimeout(() => setHoldRing(null), HOLD_RING_MS);
    return () => clearTimeout(timer);
  }, [holdRing]);

  useEffect(() => {
    if (!touchHint) return;
    const timer = setTimeout(() => setTouchHint(false), TOUCH_HINT_MS);
    return () => clearTimeout(timer);
  }, [touchHint, touchMode]);

  useEffect(() => {
    if (!connected) return;
    const openedAt = Date.now();
    const timer = setInterval(() => setConnectedFor(Math.floor((Date.now() - openedAt) / 1000)), 1000);
    const steady = setTimeout(() => setRefusal(null), STEADY_MS);
    return () => { clearInterval(timer); clearTimeout(steady); setConnectedFor(0); };
  }, [connected]);

  const reconnect = useCallback(() => {
    stop.current();
    setError(null);
    setErrorDetail(null);
    setClipboardError(null);
    setPhase("connecting");
    setAttempt(value => value + 1);
  }, []);

  return {
    t, container, desktop, phase, reconnectAttempt, error, errorDetail, refusal, clipboardError,
    resolution, touch, touchMode, setTouchMode, touchHint, setTouchHint, keyboardOpen,
    modifierStates, canPan, holdRing, inputMethod, connectedFor, latency, connected, status,
    changeResolution, toggleInputMethod, reconnect, serverId, visible, fullscreen,
  };
}

/**
 * A Windows remote desktop as a tab of the session workbench, beside SSH
 * terminals: same window, same bar, same full screen. It connects as soon
 * as the tab opens.
 *
 * Touch screens never send mouse moves — a finger drag scrolls the page —
 * so a phone could click but never move the pointer. As in Microsoft's
 * Remote Desktop app, touch input is a touchpad by default (drag moves a
 * visible pointer, tap clicks, two-finger tap right-clicks, two-finger drag
 * scrolls), or direct touch (the pointer goes where the finger is).
 *
 * Chinese and other composed text is typed with exactly one input method.
 * With both active, letters went partly to the local one and partly to the
 * remote one. By default the keys go to Windows as they are and its own
 * input method composes, like Microsoft's client: the desktop keeps the
 * focus on a non-editable element, where the browser turns the local input
 * method off. The local mode (always on touch screens, whose on-screen
 * keyboard needs a text field) lets the local input method compose and sends
 * the finished text.
 */
export function RemoteDesktopPanel(props: RemoteDesktopPanelProps) {
  const { serverName, host, onClose, onToggleFullscreen } = props;
  const {
    t, container, desktop, phase, reconnectAttempt, error, errorDetail, refusal, clipboardError,
    resolution, touch, touchMode, setTouchMode, touchHint, setTouchHint, keyboardOpen,
    modifierStates, canPan, holdRing, inputMethod, connectedFor, latency, connected, status,
    changeResolution, toggleInputMethod, reconnect, serverId, visible, fullscreen,
  } = useRemoteDesktopSession(props);

  const overlay = phase === "connected"
    ? null
    : phase === "reconnecting"
      ? t("rdp.status.reconnecting", { attempt: reconnectAttempt })
      : phase === "connecting"
        ? t("rdp.status.connecting")
        : error ? (errorDetail ?? t(error)) : t("rdp.status.disconnected");

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      style={{ display: visible ? "flex" : "none" }}
      data-testid={`rdp-panel-${serverId}`}
      data-rdp-panel=""
    >
      <RemoteDesktopToolbar
        serverName={serverName}
        host={host}
        status={status}
        t={t}
        fullscreen={fullscreen}
        touch={touch}
        touchMode={touchMode}
        keyboardOpen={keyboardOpen}
        inputMethod={inputMethod}
        resolution={resolution}
        elapsed={connected ? clockTime(connectedFor) : null}
        latency={connected ? latency : null}
        onToggleTouchMode={() => { setTouchMode(mode => mode === "touchpad" ? "touch" : "touchpad"); setTouchHint(true); }}
        onKeyboard={() => desktop.current?.keyboard.softKeyboard?.toggle()}
        onToggleInputMethod={toggleInputMethod}
        onResolutionChange={changeResolution}
        onCtrlAltDel={() => { desktop.current?.keyboard.sendCtrlAltDel(); desktop.current?.keyboard.focus(); }}
        onToggleFullscreen={onToggleFullscreen}
        onReconnect={reconnect}
        onClose={onClose}
      />
      <div className={cn("flex min-h-0 flex-1 flex-col", fullscreen ? "p-1" : "p-3")}>
        <div
          className={cn(
            "relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-black focus-within:ring-[var(--accent)]",
            fullscreen ? "rounded-lg focus-within:ring-1" : "rounded-xl border border-[var(--border-subtle)] light:border-[var(--border)] focus-within:ring-2",
          )}
        >
          <div
            ref={container}
            role="group"
            data-input-label={t("rdp.input")}
            aria-label={t("rdp.display")}
            className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
            style={{ touchAction: "none" }}
          />
          {refusal && phase === "disconnected" && error === ACCOUNT_REFUSED ? (
            <RefusedAccount serverId={serverId} refusal={refusal} onConnect={reconnect} />
          ) : overlay ? (
            // Over the last picture of a desktop that is on its way back: dimmed, so that it does not pass for the live one.
            <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/50 p-4">
              <p
                role={error ? "alert" : "status"}
                data-popover
                className={cn("max-w-lg px-4 py-2.5 text-center text-sm leading-6", error && phase === "disconnected" ? "text-[var(--danger)]" : "text-[var(--text-primary)]")}
                data-testid="rdp-overlay"
              >
                {overlay}
              </p>
            </div>
          ) : null}
          {canPan && connected ? <RdpPanControl label={t("rdp.pan.label")} onPan={(dx, dy) => desktop.current?.viewport.panView(dx, dy)} /> : null}
          {holdRing ? (
            <span
              key={holdRing.id}
              aria-hidden="true"
              data-testid="rdp-hold-ring"
              className="pointer-events-none absolute h-14 w-14 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full border-2 border-[var(--accent)]"
              style={{ left: holdRing.x, top: holdRing.y }}
            />
          ) : null}
          {/* Floating notes: a bar above the desktop would resize the remote session. */}
          {clipboardError ? (
            <p role="alert" data-popover className="pointer-events-none absolute bottom-3 left-3 max-w-[calc(100%-1.5rem)] px-3 py-2 text-xs text-[var(--warning)] sm:max-w-sm">
              {t(clipboardError)}
            </p>
          ) : touchHint && connected ? (
            <p role="status" data-popover className="pointer-events-none absolute bottom-3 left-3 max-w-[calc(100%-6rem)] px-3 py-2 text-xs text-[var(--text-secondary)] sm:max-w-sm" data-testid="rdp-touch-hint">
              {t(touchMode === "touchpad" ? "rdp.pointer.touchpadHint" : "rdp.pointer.touchHint")}
            </p>
          ) : null}
        </div>
      </div>
      {touch && keyboardOpen && connected ? (
        <RdpExtraKeys
          t={t}
          modifiers={modifierStates}
          onModifier={modifier => desktop.current?.keyboard.extraKeys.modifier(modifier)}
          onKeyDown={keysym => desktop.current?.keyboard.extraKeys.down(keysym)}
          onKeyRepeat={keysym => desktop.current?.keyboard.extraKeys.repeat(keysym)}
          onKeyUp={keysym => desktop.current?.keyboard.extraKeys.up(keysym)}
          onStart={() => desktop.current?.keyboard.extraKeys.start()}
          onHideKeyboard={() => desktop.current?.keyboard.softKeyboard?.close()}
        />
      ) : null}
    </div>
  );
}
