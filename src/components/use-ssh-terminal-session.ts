import {
  createSshTerminalConnection,
  type SshConnectionState,
  type SshTerminalConnection,
} from "@/components/ssh-terminal-connection";
import { chainSshTerminalCopyPaste } from "@/components/ssh-terminal-copy-paste";
import { resetTerminalModes } from "@/components/ssh-terminal-modes";
import { installSshTerminalIme } from "@/components/ssh-terminal-ime";
import { installSshTerminalTouchScroll } from "@/components/ssh-terminal-touch-scroll";
import { installSshTerminalContextMenuCopy } from "@/components/ssh-terminal-context-menu";
import { useCtrlLatch } from "@/components/ssh-terminal-key-row";
import { useTerminalShortcuts } from "@/components/ssh-terminal-shortcuts";
import {
  SSH_TERMINAL_FONT_SIZE_KEY,
  clampSshTerminalFontSize,
  parseSshTerminalFontSize,
  readSshTerminalFontSize,
} from "@/components/ssh-terminal-font-size";
import {
  SSH_TERMINAL_KEEP_ALIVE_KEY,
  parseSshTerminalKeepAlive,
  readSshTerminalKeepAlive,
} from "@/components/ssh-terminal-keep-alive";
import { useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import type { TerminalStatus } from "@/components/ssh-terminal-types";
import { writeLocalStorageValue } from "@/lib/browser-storage";
import { useBrowserStorageSnapshot } from "@/lib/hooks/use-browser-storage-snapshot";
import type { SshTerminalPanelProps } from "./ssh-terminal-panel";

function useTerminalSurface(serverId: string, visible: boolean) {
  const termRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<import("@xterm/xterm").Terminal | null>(null);
  const fitAddonRef = useRef<import("@xterm/addon-fit").FitAddon | null>(null);
  const searchAddonRef = useRef<import("@xterm/addon-search").SearchAddon | null>(null);
  const connectionRef = useRef<SshTerminalConnection | null>(null);
  const [inputError, setInputError] = useState<string>("");
  const [clipboardError, setClipboardError] = useState(false);
  const ctrl = useCtrlLatch();
  const ctrlApplyRef = useRef(ctrl.apply);
  useEffect(() => { ctrlApplyRef.current = ctrl.apply; }, [ctrl.apply]);
  const storedFontSize = useBrowserStorageSnapshot(SSH_TERMINAL_FONT_SIZE_KEY, readSshTerminalFontSize, null);
  const fontSize = parseSshTerminalFontSize(storedFontSize);
  // Read by the terminal effect when it builds the terminal, without
  // making the font size a reason to rebuild it.
  const fontSizeRef = useRef(fontSize);
  /** Bumped once the terminal exists, so the connection effect can wait for it. */
  const [terminalGeneration, setTerminalGeneration] = useState(0);
  const [selectHint, setSelectHint] = useState(false);

  /** Size the grid to the surface and tell the remote PTY; a no-op before the terminal exists. */
  const fitTerminal = useCallback(() => {
    const fitAddon = fitAddonRef.current;
    if (!terminalRef.current || !fitAddon) return;
    try {
      fitAddon.fit();
    } catch {
      return;
    }
    connectionRef.current?.resize();
  }, []);

  // Refit terminal when tab becomes visible (xterm needs visible DOM to fit)
  useEffect(() => {
    if (!visible) return;
    // Small delay to ensure DOM is visible before fit
    const timer = setTimeout(fitTerminal, 50);
    return () => clearTimeout(timer);
  }, [visible, fitTerminal]);

  // A new font size changes the cell size, so the grid must be measured again.
  useEffect(() => {
    fontSizeRef.current = fontSize;
    const term = terminalRef.current;
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    fitTerminal();
  }, [fontSize, fitTerminal]);

  // The terminal outlives its connections: a reconnect keeps the scrollback
  // and, when the proxy still has the shell, continues it where it was.
  useEffect(() => {
    const surface = termRef.current;
    if (!surface) return;

    let disposed = false;
    let cleanup: (() => void) | undefined;

    async function create() {
      const [{ Terminal }, { FitAddon }, { SearchAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/addon-search"),
      ]);
      await import("@xterm/xterm/css/xterm.css");
      if (disposed || !surface) return;

      const term = new Terminal({
        cursorBlink: true,
        fontSize: fontSizeRef.current,
        fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Menlo, Monaco, 'Courier New', monospace",
        // Plenty of history to scroll back through after long commands.
        scrollback: 5000,
        theme: {
          background: "#0a0e1a",
          foreground: "#e2e8f0",
          cursor: "#22d3ee",
          cursorAccent: "#0a0e1a",
          selectionBackground: "#164e63",
          black: "#1e293b",
          red: "#f87171",
          green: "#4ade80",
          yellow: "#facc15",
          blue: "#60a5fa",
          magenta: "#c084fc",
          cyan: "#22d3ee",
          white: "#e2e8f0",
          brightBlack: "#475569",
          brightRed: "#fca5a5",
          brightGreen: "#86efac",
          brightYellow: "#fde68a",
          brightBlue: "#93c5fd",
          brightMagenta: "#d8b4fe",
          brightCyan: "#67e8f9",
          brightWhite: "#f8fafc",
        },
        allowProposedApi: true,
        // While a program reports the mouse, Shift-drag selects (Windows,
        // Linux); this gives Mac the usual Option-drag.
        macOptionClickForcesSelection: true,
      });

      const fitAddon = new FitAddon();
      const searchAddon = new SearchAddon();
      term.loadAddon(fitAddon);
      term.loadAddon(searchAddon);
      term.open(surface);
      // Key handler chain: IME forwarding runs first (mobile punctuation),
      // copy/paste chords second. installSshTerminalIme attaches the
      // combined handler to xterm's single custom-key slot.
      const copyPasteHandler = chainSshTerminalCopyPaste(term, () => true, (copied) => {
        if (!disposed) setClipboardError(!copied);
      });
      const removeIme = installSshTerminalIme(term, copyPasteHandler);
      fitAddon.fit();

      terminalRef.current = term;
      fitAddonRef.current = fitAddon;
      searchAddonRef.current = searchAddon;

      const removeTouchScroll = installSshTerminalTouchScroll(term, surface);
      const removeContextMenuCopy = installSshTerminalContextMenuCopy(term, surface, () => {
        if (!disposed) setSelectHint(true);
      });

      term.onData((data: string) => {
        // Ctrl latched in the key row turns the next typed character into its control code.
        if (!connectionRef.current?.send(ctrlApplyRef.current(data))) return;
        setInputError("");
      });

      // The surface changes size with the window, the mobile drag handle,
      // full screen, the side panel and the on-screen keyboard. Observe the
      // element itself where the browser allows, one measurement per frame;
      // a hidden tab (0 × 0) waits for the `visible` refit instead.
      let pendingFrame = 0;
      const refitSurface = () => {
        if (pendingFrame) return;
        pendingFrame = requestAnimationFrame(() => {
          pendingFrame = 0;
          if (surface.clientHeight > 0) fitTerminal();
        });
      };
      const observer = typeof ResizeObserver === "function" ? new ResizeObserver(refitSurface) : null;
      if (observer) observer.observe(surface);
      else window.addEventListener("resize", refitSurface);

      cleanup = () => {
        removeIme();
        removeTouchScroll();
        removeContextMenuCopy();
        observer?.disconnect();
        window.removeEventListener("resize", refitSurface);
        if (pendingFrame) cancelAnimationFrame(pendingFrame);
        try { term.dispose(); } catch {}
        if (terminalRef.current === term) terminalRef.current = null;
        fitAddonRef.current = null;
        searchAddonRef.current = null;
      };
      setTerminalGeneration((generation) => generation + 1);
    }

    void create();

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [serverId, fitTerminal]);

  useEffect(() => {
    if (!selectHint) return;
    const timer = setTimeout(() => setSelectHint(false), 6000);
    return () => clearTimeout(timer);
  }, [selectHint]);

  return {
    termRef, terminalRef, fitAddonRef, searchAddonRef, connectionRef, terminalGeneration,
    inputError, setInputError, clipboardError, selectHint, ctrl, fontSize,
  };
}

export function useSshTerminalSession({
  ref, serverId, visible, onStatusChange, resumeForTab, tabId, freshSession,
}: SshTerminalPanelProps) {
  const { t } = useI18n();
  // Switching locale must not tear down live terminals.
  const tRef = useRef(t);
  useEffect(() => { tRef.current = t; }, [t]);
  const [connectionState, setConnectionState] = useState<SshConnectionState>({
    status: "connecting",
    message: "",
    retryAt: null,
    waitingForUser: false,
  });
  const status: TerminalStatus = connectionState.status;
  const errorMsg = connectionState.message;
  const shortcuts = useTerminalShortcuts();
  const storedKeepAlive = useBrowserStorageSnapshot(SSH_TERMINAL_KEEP_ALIVE_KEY, readSshTerminalKeepAlive, null);
  const keepAlive = parseSshTerminalKeepAlive(storedKeepAlive);
  const keepAliveRef = useRef(keepAlive);
  useEffect(() => { keepAliveRef.current = keepAlive; }, [keepAlive]);
  const [keepAliveMs, setKeepAliveMs] = useState(0);
  const [sessionNotice, setSessionNotice] = useState<"resumed" | "resumedPartial" | "fresh" | "strayMouse" | null>(null);

  // Notify parent of status changes
  useEffect(() => {
    onStatusChange?.(status);
  }, [status, onStatusChange]);

  const surface = useTerminalSurface(serverId, visible);
  const { terminalRef, fitAddonRef, connectionRef, terminalGeneration, setInputError } = surface;

  // One connection controller per terminal: it fetches handshake tokens,
  // resumes kept shells, retries drops and resets the terminal's modes when a
  // reconnect lands on a new shell (see ssh-terminal-connection).
  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    const connection = createSshTerminalConnection({
      serverId,
      terminal: term,
      fitGrid: () => {
        try { fitAddonRef.current?.fit(); } catch { /* hidden surface: the visible refit sizes it */ }
      },
      keepAlive: () => keepAliveRef.current,
      fetchHandshakeToken: async () => {
        const data = await api.post<{ token?: string }>("/api/auth/ws-token", { serverId });
        return data.token || "";
      },
      location: window.location,
      t: (key) => tRef.current(key),
      onState: setConnectionState,
      onSession: (info) => {
        setKeepAliveMs(info.keepAliveMs);
        if (info.afterReconnect || info.resumed) {
          setSessionNotice(info.resumed ? (info.replayTruncated ? "resumedPartial" : "resumed") : "fresh");
        }
      },
      onInputOverflow: () => setInputError(tRef.current("sshTerminalModal.errInputTooLarge")),
      resumeStore: resumeForTab(serverId, tabId, !!freshSession),
      onStrayMouseTracking: () => setSessionNotice("strayMouse"),
    });
    connectionRef.current = connection;
    connection.start();
    return () => {
      connection.dispose();
      if (connectionRef.current === connection) connectionRef.current = null;
    };
  }, [serverId, terminalGeneration, resumeForTab, tabId, freshSession, terminalRef, fitAddonRef, connectionRef, setInputError]);

  // A phone coming back from the lock screen, or a laptop regaining its
  // network, retries at once instead of waiting for the next scheduled try.
  useEffect(() => {
    const wake = () => {
      if (document.visibilityState === "visible") connectionRef.current?.wake();
    };
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [connectionRef]);

  // Seconds until the next automatic attempt, for the banner.
  const [retryInSeconds, setRetryInSeconds] = useState<number | null>(null);
  useEffect(() => {
    const retryAt = connectionState.retryAt;
    const update = () => setRetryInSeconds(retryAt === null ? null : Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)));
    const first = setTimeout(update, 0);
    const ticker = retryAt === null ? null : setInterval(update, 1000);
    return () => {
      clearTimeout(first);
      if (ticker) clearInterval(ticker);
    };
  }, [connectionState.retryAt]);

  // The seam notice is transient; the terminal content is the real record.
  useEffect(() => {
    if (!sessionNotice) return;
    const timer = setTimeout(() => setSessionNotice(null), 8000);
    return () => clearTimeout(timer);
  }, [sessionNotice]);

  const changeFontSize = (size: number) => {
    writeLocalStorageValue(SSH_TERMINAL_FONT_SIZE_KEY, String(clampSshTerminalFontSize(size)));
  };

  const sendCommand = (cmd: string): boolean => {
    if (!connectionRef.current?.send(cmd + "\r")) return false;
    setInputError("");
    shortcuts.rememberCommand(cmd);
    return true;
  };

  /** Send raw key sequences (Ctrl+C, arrows, …) without appending Enter. */
  const sendKeys = (data: string) => {
    if (connectionRef.current?.send(data)) setInputError("");
  };

  // Closing on purpose ends the shell; leaving or reloading the page keeps it
  // for a reconnect (see ssh-terminal-connection's resumeStore).
  useImperativeHandle(ref, () => ({ endSession: () => connectionRef.current?.end() }), [connectionRef]);

  const handleReconnect = () => {
    setInputError("");
    connectionRef.current?.reconnect();
  };

  /** Undo modes a crashed program left on (mouse reports, hidden cursor…); local only. */
  const resetTerminal = () => {
    const term = terminalRef.current;
    if (!term) return;
    resetTerminalModes(term);
    term.focus();
  };

  const changeKeepAlive = (value: boolean) => {
    writeLocalStorageValue(SSH_TERMINAL_KEEP_ALIVE_KEY, value ? "1" : "0");
  };

  return {
    termRef: surface.termRef, terminalRef, searchAddonRef: surface.searchAddonRef,
    inputError: surface.inputError, clipboardError: surface.clipboardError, selectHint: surface.selectHint,
    ctrl: surface.ctrl, fontSize: surface.fontSize, keepAlive, keepAliveMs, shortcuts,
    status, errorMsg, sessionNotice, retryInSeconds, t,
    sendCommand, sendKeys, changeFontSize, changeKeepAlive, handleReconnect, resetTerminal,
  };
}
