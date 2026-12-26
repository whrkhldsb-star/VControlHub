"use client";

import { useState, type Ref } from "react";
import { SshTerminalKeyRow } from "@/components/ssh-terminal-key-row";
import { readTerminalText, SshTerminalTextSheet } from "@/components/ssh-terminal-text-sheet";
import { isTouchScreen } from "@/lib/ui/pointer";
import type { createTerminalResumeGroup } from "@/components/ssh-terminal-keep-alive";
import { SshFileManager } from "@/components/ssh-file-manager";
import { SshTerminalSidePanel } from "@/components/ssh-terminal-side-panel";
import { SshTerminalSearchBar, SshTerminalToolbar } from "@/components/ssh-terminal-chrome";
import type { SshTerminalOperatingSystem, TerminalStatus } from "@/components/ssh-terminal-types";
import { AlertTriangle } from "@/components/icons";
import { cn } from "@/lib/ui/cn";
import { useSshTerminalSession } from "./use-ssh-terminal-session";
export type { TerminalStatus } from "@/components/ssh-terminal-types";

/** What the terminal manager can ask of a panel. */
export type SshTerminalPanelHandle = {
  /** The user closed this terminal (tab ×, Escape, close all): end its shell. */
  endSession(): void;
};

export type SshTerminalPanelProps = {
  ref?: Ref<SshTerminalPanelHandle>;
  resumeForTab: ReturnType<typeof createTerminalResumeGroup>;
  tabId: string;
  freshSession?: boolean;
  serverId: string;
  serverName: string;
  host: string;
  /** Shell family used to choose commands that are safe for this server. */
  operatingSystem: SshTerminalOperatingSystem;
  /** When false, the panel is hidden via CSS but keeps its WS + terminal alive. */
  visible: boolean;
  /** The close button: the manager asks first where a shell would end, and then calls `endSession`. */
  onCloseRequest: () => void;
  /** Called when connection status changes (for tab badge display). */
  onStatusChange?: (status: TerminalStatus) => void;
  /** Full screen: the terminal fills the viewport, chrome shrinks to a strip. */
  fullscreen?: boolean;
  /** Absent when the host offers no full-screen mode. */
  onToggleFullscreen?: () => void;
};

export function SshTerminalPanel(props: SshTerminalPanelProps) {
  const { serverId, serverName, host, operatingSystem, visible, onCloseRequest, fullscreen = false, onToggleFullscreen } = props;
  const {
    t, termRef, terminalRef, searchAddonRef, ctrl, fontSize, keepAlive, keepAliveMs, shortcuts,
    inputError, clipboardError, selectHint, status, errorMsg, sessionNotice, retryInSeconds,
    sendCommand, sendKeys, changeFontSize, changeKeepAlive, handleReconnect, resetTerminal,
  } = useSshTerminalSession(props);
  const [showSidePanel, setShowSidePanel] = useState(false);
  const [showFileManager, setShowFileManager] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [terminalSearch, setTerminalSearch] = useState("");
  // A touch screen gets the key row under the terminal and the text sheet; a mouse selects in the terminal.
  const [touch] = useState(isTouchScreen);
  const [terminalText, setTerminalText] = useState<string | null>(null);

  const searchTerminal = (direction: "next" | "previous" = "next") => {
    const query = terminalSearch.trim();
    if (!query || !searchAddonRef.current) return;
    if (direction === "previous") { searchAddonRef.current.findPrevious(query); }
    else { searchAddonRef.current.findNext(query); }
  };

  /** Clearing the search also folds the bar away: it opens from the toolbar's search button. */
  const clearTerminalSearch = () => {
    setTerminalSearch("");
    searchAddonRef.current?.clearDecorations();
    setShowSearch(false);
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      style={{ display: visible ? "flex" : "none" }}
      data-testid={`ssh-terminal-panel-${serverId}`}
    >
      <SshTerminalToolbar
        serverName={serverName}
        host={host}
        status={status}
        t={t}
        showSidePanel={showSidePanel}
        showFileManager={showFileManager}
        showSearch={showSearch}
        fullscreen={fullscreen}
        onToggleSearch={() => (showSearch ? clearTerminalSearch() : setShowSearch(true))}
        onToggleSidePanel={() => setShowSidePanel(!showSidePanel)}
        onToggleFileManager={() => setShowFileManager(!showFileManager)}
        onToggleFullscreen={onToggleFullscreen}
        onReconnect={handleReconnect}
        onClose={onCloseRequest}
      />

      {/* Error banner */}
      {errorMsg && (status === "error" || status === "closed") && (
        <div data-tone="danger" className="mx-4 mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-[var(--danger-border)] px-4 py-2 text-sm text-[var(--danger)]">
          <AlertTriangle size={15} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{errorMsg}</span>
          {retryInSeconds !== null && (
            <span className="text-xs text-[var(--text-muted)]" data-testid="ssh-terminal-retry">
              {t("sshTerminalModal.autoReconnectIn", { seconds: retryInSeconds })}
            </span>
          )}
        </div>
      )}

      {/* Terminal + side panel */}
      {inputError && <p role="alert" className="mx-4 mt-3 text-sm text-[var(--danger)]">{inputError}</p>}
      {clipboardError && <p role="alert" className="mx-4 mt-3 text-sm text-[var(--danger)]">{t("sshTerminalModal.errClipboardCopy")}</p>}
      {sessionNotice && (
        <p role="status" className="mx-4 mt-3 text-xs text-[var(--text-secondary)]" data-testid="ssh-terminal-session-notice">
          {t(
            sessionNotice === "fresh"
              ? "sshTerminalModal.sessionFresh"
              : sessionNotice === "strayMouse"
                ? "sshTerminalModal.strayMouseOff"
                : sessionNotice === "resumedPartial" ? "sshTerminalModal.sessionResumedPartial" : "sshTerminalModal.sessionResumed",
          )}
        </p>
      )}
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain lg:flex-row lg:overflow-hidden",
          fullscreen ? "gap-2 p-1" : "gap-3 p-3",
        )}
      >
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
          {/* Folded until asked for: its row belongs to the terminal. Full screen keeps every row for the terminal. */}
          {showSearch && !fullscreen && (
            <SshTerminalSearchBar
              serverId={serverId}
              t={t}
              terminalSearch={terminalSearch}
              onSearchChange={setTerminalSearch}
              onSearch={searchTerminal}
              onClear={clearTerminalSearch}
            />
          )}
          {/* The border lives on this frame, not on the element xterm is
              fitted to: FitAddon sizes the grid from its host's computed
              box, and with border-box sizing a bordered host reports the
              border as usable space. On wide screens the surface takes
              exactly the space left in the dialog — a fixed minimum there
              made the grid taller than the visible area, so the bottom
              rows (prompt and cursor) were clipped outside full screen.
              Below lg the same holds unless a side panel is stacked under
              the terminal: only then keep a usable minimum and let the
              column scroll between terminal and panel. */}
          <div
            className={cn(
              "relative flex min-h-0 min-w-0 flex-1 w-full overflow-hidden bg-[var(--surface-root)]",
              (showFileManager || showSidePanel) && "min-h-[280px] lg:min-h-0",
              fullscreen ? "rounded-lg" : "rounded-xl border border-[var(--border-subtle)] light:border-[var(--border)]",
            )}
          >
            <div ref={termRef} data-testid="ssh-terminal-surface" className="min-h-0 min-w-0 flex-1 overflow-hidden" />
            {/* Floats over the terminal: a notice above it would change the
                row count when it comes and goes, and xterm clears the
                selection on every row change. */}
            {selectHint && (
              <p
                role="status"
                data-popover
                data-testid="ssh-terminal-select-hint"
                className="pointer-events-none absolute bottom-3 right-3 max-w-[calc(100%-1.5rem)] px-3 py-2 text-xs text-[var(--text-secondary)] sm:max-w-sm"
              >
                {t("sshTerminalModal.selectHint")}
              </p>
            )}
          </div>
          {touch && (
            <SshTerminalKeyRow
              t={t}
              ctrl={ctrl}
              onSend={sendKeys}
              applicationCursor={() => terminalRef.current?.modes.applicationCursorKeysMode ?? false}
              onShowText={() => setTerminalText(terminalRef.current ? readTerminalText(terminalRef.current) : "")}
            />
          )}
        </div>
        {showFileManager && <SshFileManager serverId={serverId} />}
        {showSidePanel && (
          <SshTerminalSidePanel
            serverId={serverId}
            operatingSystem={operatingSystem}
            connected={status === "connected"}
            touch={touch}
            t={t}
            shortcuts={shortcuts}
            sendCommand={sendCommand}
            sendKeys={sendKeys}
            fontSize={fontSize}
            onFontSizeChange={changeFontSize}
            keepAlive={keepAlive}
            keepAliveMinutes={keepAliveMs > 0 ? Math.round(keepAliveMs / 60_000) : null}
            onKeepAliveChange={changeKeepAlive}
            onResetTerminal={resetTerminal}
          />
        )}
      </div>
      <SshTerminalTextSheet t={t} text={terminalText} onClose={() => setTerminalText(null)} />
    </div>
  );
}
