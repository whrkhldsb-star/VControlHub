import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useVisualViewportBox, type ViewportBox } from "@/components/ssh-terminal-viewport";
import type { SshTerminalManagerProps } from "./ssh-terminal-tabs";

function useWorkbenchFullscreen() {
  const [fullscreen, setFullscreen] = useState(false);
  // Whether the browser granted its own full screen for our mode; iOS Safari
  // has no Fullscreen API for a page, so the mode then lives in CSS alone.
  const browserFullscreenRef = useRef(false);

  const exitFullscreen = useCallback(() => {
    setFullscreen(false);
    if (browserFullscreenRef.current && document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
    browserFullscreenRef.current = false;
  }, []);

  const enterFullscreen = useCallback(() => {
    setFullscreen(true);
    const root = document.documentElement;
    if (document.fullscreenElement || typeof root.requestFullscreen !== "function") return;
    root.requestFullscreen().then(
      () => { browserFullscreenRef.current = true; },
      () => {},
    );
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (fullscreen) exitFullscreen();
    else enterFullscreen();
  }, [fullscreen, enterFullscreen, exitFullscreen]);

  // Leaving the browser's full screen (Esc, the back gesture) leaves ours too.
  useEffect(() => {
    const handleFullscreenChange = () => {
      if (document.fullscreenElement || !browserFullscreenRef.current) return;
      browserFullscreenRef.current = false;
      setFullscreen(false);
    };
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", handleFullscreenChange);
  }, []);

  // The manager unmounts with its last tab; give the screen back then.
  useEffect(() => () => {
    if (browserFullscreenRef.current && document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
  }, []);
  return { fullscreen, toggleFullscreen, exitFullscreen };
}

function useWorkbenchHeight(fullscreen: boolean) {
  const [mobileHeight, setMobileHeight] = useState<number | null>(null);
  const dragStateRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const viewportBox = useVisualViewportBox();

  const handleMobileDragStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (window.innerWidth >= 640) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStateRef.current = {
      startY: event.clientY,
      startHeight: mobileHeight ?? window.innerHeight,
    };
  }, [mobileHeight]);

  const handleMobileDragMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag) return;
    const viewportHeight = window.innerHeight;
    const nextHeight = Math.max(
      Math.min(viewportHeight, drag.startHeight + drag.startY - event.clientY),
      Math.min(360, viewportHeight),
    );
    setMobileHeight(nextHeight);
  }, []);

  const handleMobileDragEnd = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    dragStateRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Pointer capture may already have been released by the browser.
    }
  }, []);

  useEffect(() => {
    const handleViewportResize = () => {
      if (window.innerWidth >= 640) setMobileHeight(null);
    };
    window.addEventListener("resize", handleViewportResize);
    return () => window.removeEventListener("resize", handleViewportResize);
  }, []);

  return { fullscreenStyle: workbenchBox(fullscreen, viewportBox, mobileHeight), handleMobileDragStart, handleMobileDragMove, handleMobileDragEnd };
}

/**
 * Full screen, and every phone, size the box to the visible area: on a phone that is what remains above the
 * on-screen keyboard, so the key row under the terminal sits on the keyboard and the terminal shrinks instead
 * of hiding its prompt behind the keys. Full screen is moved down to where the visual viewport sits when the
 * browser has scrolled the page; a phone's box, anchored at the foot of the layout viewport, is lifted to the
 * foot of the visible area.
 */
export function workbenchBox(
  fullscreen: boolean,
  viewportBox: ViewportBox | null,
  mobileHeight: number | null,
  layout: { width: number; height: number } = typeof window === "undefined" ? { width: 0, height: 0 } : { width: window.innerWidth, height: window.innerHeight },
): { height?: string; transform?: string } {
  if (fullscreen && viewportBox) {
    return { height: `${viewportBox.height}px`, transform: viewportBox.offsetTop > 0 ? `translateY(${viewportBox.offsetTop}px)` : undefined };
  }
  if (!fullscreen && viewportBox && layout.width > 0 && layout.width < 640) {
    const height = Math.min(mobileHeight ?? viewportBox.height, viewportBox.height);
    const lift = layout.height - (viewportBox.offsetTop + viewportBox.height);
    return { height: `${height}px`, transform: lift > 0 ? `translateY(-${lift}px)` : undefined };
  }
  return { height: !fullscreen && mobileHeight ? `${mobileHeight}px` : undefined };
}

function useWorkbenchKeys(
  { tabs, activeTabIndex, onTabSelect }: SshTerminalManagerProps,
  minimized: boolean,
  setMinimized: (next: boolean) => void,
  fullscreen: boolean,
  exitFullscreen: () => void,
) {
  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      // A remote desktop with the focus gets every key: Ctrl+Tab and Ctrl+M belong to Windows there.
      if (e.target instanceof Element && e.target.closest("[data-rdp-panel]")) return;
      // Ctrl/Cmd+Tab to cycle tabs
      if ((e.ctrlKey || e.metaKey) && e.key === "Tab") {
        e.preventDefault();
        const next = e.shiftKey
          ? (activeTabIndex - 1 + tabs.length) % tabs.length
          : (activeTabIndex + 1) % tabs.length;
        onTabSelect(next);
        return;
      }

      // Whether the key was typed into something that consumes it: the
      // terminal, an editor, a search box (Ctrl+M used to steal the
      // carriage return from the shell's own Ctrl+M).
      const typing = (() => {
        const target = e.target;
        if (!(target instanceof HTMLElement)) return false;
        const tag = target.tagName;
        return target.isContentEditable ||
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.closest(".xterm, .xterm-helper-textarea, [role='textbox'], [role='application']") !== null;
      })();

      // Ctrl/Cmd+M to toggle minimize
      if ((e.ctrlKey || e.metaKey) && e.key === "m" && !typing) {
        e.preventDefault();
        setMinimized(!minimized);
        return;
      }

      // Escape: leave full screen, else fold the workbench away — only if
      // expanded AND the user is not typing into an editable field
      // (terminal xterm textarea, search boxes, etc.). It never ends a
      // shell: closing a tab is an explicit click.
      if (e.key === "Escape" && !minimized) {
        // A dialog (delete a file, close all tabs) closes itself on Escape and marks the event handled; the key must not
        // also fold the shell behind it.
        if (e.defaultPrevented || document.querySelector("[aria-modal='true']")) return;
        if (typing) return;
        e.preventDefault();
        if (fullscreen) {
          exitFullscreen();
          return;
        }
        setMinimized(true);
      }
    },
    [activeTabIndex, tabs.length, onTabSelect, minimized, setMinimized, fullscreen, exitFullscreen],
  );

  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown]);
}

export function useTerminalWorkbench(props: SshTerminalManagerProps) {
  const { minimized: controlledMinimized, onMinimizedChange, openSeq = 0 } = props;
  const [localMinimized, setLocalMinimized] = useState(false);
  const minimized = controlledMinimized ?? localMinimized;
  const setMinimized = useCallback((next: boolean) => {
    if (onMinimizedChange) onMinimizedChange(next);
    else setLocalMinimized(next);
  }, [onMinimizedChange]);
  const workbenchRef = useRef<HTMLDivElement | null>(null);
  // An open request for a tab that already exists changed nothing visible before: with the workbench folded the
  // click seemed dead. The provider unfolds it; here the keyboard focus follows to the requested tab.
  useEffect(() => {
    if (openSeq === 0) return;
    const timer = window.setTimeout(() => {
      const root = workbenchRef.current;
      if (!root) return;
      // A touch device raises its keyboard for the terminal input: there the tab gets the focus instead.
      const finePointer = typeof window.matchMedia !== "function" || window.matchMedia("(pointer: fine)").matches;
      const surface = finePointer
        ? root.querySelector<HTMLElement>("[data-terminal-active='true'] .xterm-helper-textarea")
        : null;
      (surface ?? root.querySelector<HTMLElement>("[role='tab'][aria-selected='true']"))?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [openSeq]);

  const { fullscreen, toggleFullscreen, exitFullscreen } = useWorkbenchFullscreen();
  const size = useWorkbenchHeight(fullscreen);
  useWorkbenchKeys(props, minimized, setMinimized, fullscreen, exitFullscreen);
  return { minimized, setMinimized, workbenchRef, fullscreen, toggleFullscreen, ...size };
}
