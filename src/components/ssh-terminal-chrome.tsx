"use client";

import { UI_INPUT, type Tone } from "@/lib/ui/classes";
import { isImeComposition } from "@/lib/ui/keyboard";
import { cn } from "@/lib/ui/cn";
import type { ReactNode } from "react";

import type { TerminalStatus } from "@/components/ssh-terminal-types";
import { ActionButton } from "@/components/action-button";
import { ArrowDown, ArrowUp, ClipboardList, Folder, Hand, Keyboard, Languages, Maximize2, Minimize2, Monitor, MousePointer, Search, Server, X } from "@/components/icons";
import { StatusBadge } from "@/components/status-badge";

type TFn = (key: string, vars?: Record<string, string | number>) => string;

export const chipBase = "min-h-9 any-pointer-coarse:min-h-11 any-pointer-coarse:min-w-11 rounded-full border px-3 py-1 text-xs transition";
export const chipIdle = "border-[var(--border-subtle)] light:border-[var(--border)] bg-[var(--surface-subtle)] light:bg-[var(--surface)] text-[var(--text-secondary)] light:text-[var(--text-muted)] hover:bg-[var(--surface-elevated)] light:hover:bg-[var(--surface-hover)]/50";
export const chipActive = "border-[var(--color-action-border)] bg-[var(--color-action-bg)] text-[var(--color-action-text)]";
/** Chip whose icon stands alone (phones, the full-screen strip): a square touch target. */
export const chipIcon = "inline-flex min-h-9 min-w-9 items-center justify-center";

/** Status badge tone and label shared by the SSH and remote desktop toolbars. */
function sessionStatus(status: TerminalStatus, t: TFn): { tone: Tone; label: string } {
  return {
    tone: status === "connected" ? "success" : status === "connecting" ? "warning" : "danger",
    label: status === "connected"
      ? t("sshTerminalModal.statusConnected")
      : status === "connecting"
        ? t("sshTerminalModal.statusConnecting")
        : status === "error"
          ? t("sshTerminalModal.statusError")
          : t("sshTerminalModal.statusClosed"),
  };
}

/** The actions may scroll on a narrow phone. Keep the way out of full screen in reach. */
function FullscreenStrip({ serverName, status, t, latency, children, onExit, exitTestId }: {
  serverName: string;
  status: TerminalStatus;
  t: TFn;
  latency?: ReactNode;
  children: ReactNode;
  onExit?: () => void;
  exitTestId: string;
}) {
  const { tone, label } = sessionStatus(status, t);
  return (
    <div className="flex min-w-0 items-center gap-1 border-b border-[var(--border-subtle)] px-2 py-1 light:border-[var(--border)]">
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto overscroll-x-contain">
        <StatusBadge tone={tone} size="sm" role="status" aria-live="polite">{label}</StatusBadge>
        <span className="min-w-0 truncate text-xs font-medium text-[var(--text-primary)]" title={serverName}>{serverName}</span>
        {latency}
        <div className="ml-auto flex shrink-0 items-center gap-1">{children}</div>
      </div>
      <button
        type="button"
        onClick={onExit}
        aria-label={t("sshTerminalModal.fullscreenExit")}
        title={t("sshTerminalModal.fullscreenExit")}
        className={cn(chipBase, chipIcon, chipIdle, "shrink-0")}
        data-testid={exitTestId}
      >
        <Minimize2 size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

export function SshTerminalToolbar({
  serverName,
  host,
  status,
  t,
  showSidePanel,
  showFileManager,
  showSearch = false,
  fullscreen = false,
  onToggleSearch,
  onToggleSidePanel,
  onToggleFileManager,
  onToggleFullscreen,
  onReconnect,
  onClose,
}: {
  serverName: string;
  host: string;
  status: TerminalStatus;
  t: TFn;
  showSidePanel: boolean;
  showFileManager: boolean;
  /** The search bar is open under the toolbar. */
  showSearch?: boolean;
  /** Full screen: the whole viewport is the terminal, so the bar shrinks to a strip. */
  fullscreen?: boolean;
  /** Absent when the host offers no search (full screen has none). */
  onToggleSearch?: () => void;
  onToggleSidePanel: () => void;
  onToggleFileManager: () => void;
  /** Absent when the host cannot go full screen (no toggle is shown). */
  onToggleFullscreen?: () => void;
  onReconnect: () => void;
  onClose: () => void;
}) {
  const reconnectButton = (status === "error" || status === "closed") && (
    <ActionButton size="sm" variant="outline" onClick={onReconnect} data-tone="accent">
      {t("sshTerminalModal.reconnect")}
    </ActionButton>
  );

  if (fullscreen) {
    return (
      <FullscreenStrip serverName={serverName} status={status} t={t} onExit={onToggleFullscreen} exitTestId="ssh-terminal-fullscreen-exit">
        {reconnectButton}
        <button
          type="button"
          onClick={onToggleSidePanel}
          aria-expanded={showSidePanel}
          aria-label={t("sshTerminalModal.panelToggle")}
          title={t("sshTerminalModal.panelToggle")}
          className={cn(chipBase, chipIcon, showSidePanel ? chipActive : chipIdle)}
        >
          <ClipboardList size={14} aria-hidden="true" />
        </button>
      </FullscreenStrip>
    );
  }

  const { tone: statusTone, label: statusLabel } = sessionStatus(status, t);
  return (
    // One row on a phone: the tab above already names the server, so the row keeps the host, the state and icons.
    <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] light:border-[var(--border)] px-3 py-1.5 sm:flex-wrap sm:px-4 sm:py-2 max-sm:overflow-x-auto max-sm:overscroll-x-contain">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Server size={15} className="shrink-0 text-[var(--text-muted)] max-sm:hidden" aria-hidden="true" />
        <span className="truncate text-sm font-medium text-[var(--text-primary)] max-sm:hidden">
          {serverName}
        </span>
        <span className="truncate text-xs text-[var(--text-secondary)]">{host}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 sm:ml-auto sm:flex-wrap sm:gap-2">
        <StatusBadge tone={statusTone} size="md" role="status" aria-live="polite">
          {statusLabel}
        </StatusBadge>
        {onToggleSearch && (
          <button
            type="button"
            onClick={onToggleSearch}
            aria-expanded={showSearch}
            aria-label={t("sshTerminalModal.searchLabel")}
            title={t("sshTerminalModal.searchLabel")}
            data-testid="ssh-terminal-search-toggle"
            className={cn(chipBase, chipIcon, showSearch ? chipActive : chipIdle)}
          >
            <Search size={14} aria-hidden="true" />
          </button>
        )}
        {/* Phones get icon-only chips so the row stays one line and the terminal keeps its height. */}
        <button
          type="button"
          onClick={onToggleSidePanel}
          aria-expanded={showSidePanel}
          aria-label={t("sshTerminalModal.panelToggle")}
          title={t("sshTerminalModal.panelToggle")}
          className={cn(chipBase, chipIcon, "sm:min-w-0", showSidePanel ? chipActive : chipIdle)}
        >
          <ClipboardList size={14} className="sm:mr-1" aria-hidden="true" />
          <span className="hidden sm:inline">{t("sshTerminalModal.panelToggle")}</span>
        </button>
        <button
          type="button"
          onClick={onToggleFileManager}
          aria-expanded={showFileManager}
          aria-label={t("sshFileManager.toggle")}
          title={t("sshFileManager.toggle")}
          className={cn(chipBase, chipIcon, "sm:min-w-0", showFileManager ? chipActive : chipIdle)}
        >
          <Folder size={14} className="sm:mr-1" aria-hidden="true" />
          <span className="hidden sm:inline">{t("sshFileManager.toggle")}</span>
        </button>
        {onToggleFullscreen && (
          <button
            type="button"
            onClick={onToggleFullscreen}
            aria-label={t("sshTerminalModal.fullscreen")}
            title={t("sshTerminalModal.fullscreen")}
            className={cn(chipBase, chipIcon, "sm:min-w-0", chipIdle)}
            data-testid="ssh-terminal-fullscreen-enter"
          >
            <Maximize2 size={14} className="sm:mr-1" aria-hidden="true" />
            <span className="hidden sm:inline">{t("sshTerminalModal.fullscreen")}</span>
          </button>
        )}
        {reconnectButton}
        {/* A phone closes with the tab's own button above; this one would push the row onto a second line. */}
        <button
          type="button"
          onClick={onClose}
          aria-label={t("sshTerminalModal.ariaClose")}
          className={cn(chipBase, chipIdle, "max-sm:hidden")}
        >
          {t("sshTerminalModal.close")}
        </button>
      </div>
    </div>
  );
}

export type RemoteDesktopTouchMode = "touchpad" | "touch";
/** Remote: keys go to Windows and its input method composes. Local: the browser's input method composes and the text is sent. */
export type RemoteDesktopInputMethod = "remote" | "local";

/**
 * The remote desktop's resolution: "auto" follows the panel (a desktop the size
 * of the window, shown pixel for pixel); the others keep the desktop at that
 * size and scale it into the panel, a phone or a small window included.
 */
export const REMOTE_DESKTOP_RESOLUTIONS = ["auto", "1280x720", "1600x900", "1920x1080", "2560x1440"] as const;
export type RemoteDesktopResolution = (typeof REMOTE_DESKTOP_RESOLUTIONS)[number];

/**
 * The remote desktop's bar, built like the SSH one: name and host, status,
 * then chips. On touch screens it adds the two things a phone needs and a
 * desktop does not — the on-screen keyboard and the pointer mode (a touchpad
 * with a visible pointer, as in Microsoft's Remote Desktop app, or direct touch).
 */
export function RemoteDesktopToolbar({
  serverName,
  host,
  status,
  t,
  fullscreen = false,
  touch,
  touchMode,
  keyboardOpen = false,
  inputMethod,
  resolution,
  elapsed,
  latency,
  onToggleTouchMode,
  onKeyboard,
  onToggleInputMethod,
  onResolutionChange,
  onCtrlAltDel,
  onToggleFullscreen,
  onReconnect,
  onClose,
}: {
  serverName: string;
  host: string;
  status: TerminalStatus;
  t: TFn;
  fullscreen?: boolean;
  /** A touch screen: show the keyboard and pointer-mode chips. */
  touch: boolean;
  touchMode: RemoteDesktopTouchMode;
  /** The on-screen keyboard is up: its chip is pressed, and tapping it again lowers the keyboard. */
  keyboardOpen?: boolean;
  /** Which input method composes Chinese and other text (mouse and keyboard devices). */
  inputMethod: RemoteDesktopInputMethod;
  resolution: RemoteDesktopResolution;
  /** Connected time, e.g. "03:12"; null while not connected. */
  elapsed: string | null;
  /** Round trip between the browser and the hub in ms; null until measured. */
  latency?: number | null;
  onToggleTouchMode: () => void;
  onKeyboard: () => void;
  onToggleInputMethod: () => void;
  onResolutionChange: (resolution: RemoteDesktopResolution) => void;
  onCtrlAltDel: () => void;
  onToggleFullscreen?: () => void;
  onReconnect: () => void;
  onClose: () => void;
}) {
  const connected = status === "connected";
  const pointerLabel = t(touchMode === "touchpad" ? "rdp.pointer.touchpad" : "rdp.pointer.touch");
  const reconnectButton = (status === "error" || status === "closed") && (
    <ActionButton size="sm" variant="outline" onClick={onReconnect} data-tone="accent">
      {t("sshTerminalModal.reconnect")}
    </ActionButton>
  );
  // Phones: icon-only chips, so the bar stays one row and the desktop keeps its height.
  const chip = (label: string, icon: ReactNode, onClick: () => void, extra?: { pressed?: boolean; disabled?: boolean; testId?: string; iconOnly?: boolean; title?: string; keepFocus?: boolean }) => (
    <button
      type="button"
      onClick={onClick}
      // The press must not move the focus off the keyboard's text field: that would lower the
      // keyboard before the click, and the click would raise it again.
      onMouseDown={extra?.keepFocus ? event => event.preventDefault() : undefined}
      disabled={extra?.disabled}
      aria-pressed={extra?.pressed}
      aria-label={label}
      title={extra?.title ?? label}
      data-testid={extra?.testId}
      className={cn(chipBase, chipIcon, !extra?.iconOnly && "sm:min-w-0", extra?.pressed ? chipActive : chipIdle, "disabled:opacity-50")}
    >
      {icon}
      {!extra?.iconOnly && <span className="hidden sm:ml-1 sm:inline">{label}</span>}
    </button>
  );
  // A touch screen types with its own on-screen keyboard: always the local input method.
  const inputMethodChip = !touch && chip(
    t(inputMethod === "remote" ? "rdp.inputMethod.remote" : "rdp.inputMethod.local"),
    <Languages size={14} aria-hidden="true" />,
    onToggleInputMethod,
    { testId: "rdp-input-method", iconOnly: fullscreen, title: t(inputMethod === "remote" ? "rdp.inputMethod.remoteHint" : "rdp.inputMethod.localHint") },
  );
  // In both bars and on every device: a fixed desktop scaled into the panel
  // is what a phone or a small window needs, and full screen too can choose.
  const resolutionSelect = (
    <select
      value={resolution}
      onChange={(event) => onResolutionChange(event.target.value as RemoteDesktopResolution)}
      aria-label={t("rdp.resolution.label")}
      title={t("rdp.resolution.hint")}
      className={cn(chipBase, chipIdle, "cursor-pointer tabular-nums")}
      data-testid="rdp-resolution"
    >
      {REMOTE_DESKTOP_RESOLUTIONS.map((value) => (
        <option key={value} value={value}>{value === "auto" ? t("rdp.resolution.auto") : value.replace("x", " × ")}</option>
      ))}
    </select>
  );
  // Tells a slow network path (high and rising) from a slow desktop (low here,
  // laggy picture): queueing on the way counts, the hub-to-Windows leg does not.
  const latencyNote = latency != null && (
    <span
      className={cn("shrink-0 text-xs tabular-nums", latency >= 300 ? "text-[var(--danger)]" : latency >= 120 ? "text-[var(--warning)]" : "text-[var(--text-muted)]")}
      title={t("rdp.latencyHint")}
      data-testid="rdp-latency"
    >
      {t("rdp.latency", { ms: latency })}
    </span>
  );
  const touchChips = touch && (
    <>
      {chip(t("rdp.keyboard"), <Keyboard size={14} aria-hidden="true" />, onKeyboard, { disabled: !connected, iconOnly: fullscreen, testId: "rdp-keyboard", pressed: keyboardOpen, keepFocus: true, title: t(keyboardOpen ? "rdp.keyboard.hide" : "rdp.keyboard.show") })}
      {chip(pointerLabel, touchMode === "touchpad" ? <MousePointer size={14} aria-hidden="true" /> : <Hand size={14} aria-hidden="true" />, onToggleTouchMode, { iconOnly: fullscreen, testId: "rdp-pointer-mode" })}
    </>
  );

  if (fullscreen) {
    return (
      <FullscreenStrip serverName={serverName} status={status} t={t} latency={latencyNote} onExit={onToggleFullscreen} exitTestId="rdp-fullscreen-exit">
        {reconnectButton}
        {touchChips}
        {inputMethodChip}
        {resolutionSelect}
        {chip("Ctrl+Alt+Del", <span className="text-[10px] font-semibold">CAD</span>, onCtrlAltDel, { disabled: !connected, iconOnly: true })}
      </FullscreenStrip>
    );
  }

  const { tone: statusTone, label: statusLabel } = sessionStatus(status, t);
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] light:border-[var(--border)] px-4 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <Monitor size={15} className="shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        <span className="truncate text-sm font-medium text-[var(--text-primary)]">{serverName}</span>
        <span className="truncate text-xs text-[var(--text-secondary)]">{host}</span>
      </div>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        <StatusBadge tone={statusTone} size="md" role="status" aria-live="polite">
          {statusLabel}
        </StatusBadge>
        {elapsed && <span className="hidden text-xs tabular-nums text-[var(--text-muted)] sm:inline" title={t("rdp.elapsed", { time: elapsed })}>{elapsed}</span>}
        {latencyNote}
        {touchChips}
        {inputMethodChip}
        {chip("Ctrl+Alt+Del", <span className="text-[10px] font-semibold sm:hidden">CAD</span>, onCtrlAltDel, { disabled: !connected })}
        {resolutionSelect}
        {onToggleFullscreen && (
          <button
            type="button"
            onClick={onToggleFullscreen}
            aria-label={t("sshTerminalModal.fullscreen")}
            title={t("sshTerminalModal.fullscreen")}
            className={cn(chipBase, chipIcon, "sm:min-w-0", chipIdle)}
            data-testid="rdp-fullscreen-enter"
          >
            <Maximize2 size={14} className="sm:mr-1" aria-hidden="true" />
            <span className="hidden sm:inline">{t("sshTerminalModal.fullscreen")}</span>
          </button>
        )}
        {reconnectButton}
        <button
          type="button"
          onClick={onClose}
          aria-label={t("rdp.closeAria")}
          title={t("rdp.closeAria")}
          className={cn(chipBase, chipIcon, "sm:min-w-0", chipIdle)}
        >
          <X size={14} className="sm:hidden" aria-hidden="true" />
          <span className="hidden sm:inline">{t("sshTerminalModal.close")}</span>
        </button>
      </div>
    </div>
  );
}

export function SshTerminalSearchBar({
  serverId,
  t,
  terminalSearch,
  onSearchChange,
  onSearch,
  onClear,
}: {
  serverId: string;
  t: TFn;
  terminalSearch: string;
  onSearchChange: (value: string) => void;
  onSearch: (direction: "next" | "previous") => void;
  onClear: () => void;
}) {
  return (
    // One row on phones too: the input flexes and the buttons shrink to
    // symbols, so the search bar does not take terminal rows away.
    <div data-inset className="flex items-center gap-2 light:border-[var(--border)] light:bg-[var(--surface)] p-2">
      <label htmlFor={`ssh-terminal-search-${serverId}`} className="sr-only">
        {t("sshTerminalModal.searchLabel")}
      </label>
      <input
        id={`ssh-terminal-search-${serverId}`}
        value={terminalSearch}
        onChange={(e) => onSearchChange(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposition(e)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            onSearch(e.shiftKey ? "previous" : "next");
          }
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClear();
          }
        }}
        placeholder={t("sshTerminalModal.searchPlaceholder")}
        className={cn(
          UI_INPUT,"min-h-10 min-w-0 flex-1 placeholder:text-[var(--text-muted)]/20 sm:min-w-[180px]",
        )}
      />
      <ActionButton variant="outline"
        onClick={() => onSearch("previous")}
        aria-label={t("sshTerminalModal.searchPrevious")}
        data-tone="accent"
        className="shrink-0 max-sm:!min-w-11 max-sm:!px-0"
      >
        <ArrowUp size={16} aria-hidden className="sm:hidden" />
        <span className="max-sm:hidden">{t("sshTerminalModal.searchPrevious")}</span>
      </ActionButton>
      <ActionButton variant="outline"
        onClick={() => onSearch("next")}
        aria-label={t("sshTerminalModal.searchNext")}
        data-tone="accent"
        className="shrink-0 max-sm:!min-w-11 max-sm:!px-0">
        <ArrowDown size={16} aria-hidden className="sm:hidden" />
        <span className="max-sm:hidden">{t("sshTerminalModal.searchNext")}</span>
      </ActionButton>
      <ActionButton variant="secondary"
        onClick={onClear}
        aria-label={t("sshTerminalModal.searchClear")}
        className="shrink-0 max-sm:!min-w-11 max-sm:!px-0">
        <X size={16} aria-hidden className="sm:hidden" />
        <span className="max-sm:hidden">{t("sshTerminalModal.searchClear")}</span>
      </ActionButton>
    </div>
  );
}
