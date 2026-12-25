import { useCallback, useRef, useState, type ReactNode } from "react";
import { X } from "@/components/icons";
import { useI18n } from "@/lib/i18n/use-locale";
import { cn } from "@/lib/ui/cn";
import { SshTerminalPanel, type SshTerminalPanelHandle, type TerminalStatus } from "@/components/ssh-terminal-panel";
import { RemoteDesktopPanel, type RemoteDesktopPanelHandle } from "@/components/remote-desktop-panel";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { SshTerminalOperatingSystem } from "@/components/ssh-terminal-types";
import { createTerminalResumeGroup } from "@/components/ssh-terminal-keep-alive";

export type SshTerminalTab = {
  id: string; // `${serverId}-${nonce}` to allow re-opening same server
  /** An SSH terminal (default) or a Windows remote desktop; both live in this workbench. */
  kind?: "ssh" | "rdp";
  serverId: string;
  serverName: string;
  host: string;
  operatingSystem?: SshTerminalOperatingSystem;
  status: TerminalStatus;
  /** The second, third… shell on one server ("New session"); the first has none. Shown on the tab. */
  sessionOrdinal?: number;
  /**
   * A new shell, never the one this page last kept for the server: the stored resume id belongs to the
   * server's other tab, and resuming it would take that tab's shell over instead of starting another.
   */
  freshSession?: boolean;
};

export type SshTerminalManagerProps = {
  /** Currently open tabs. The manager is rendered when tabs.length > 0. */
  tabs: SshTerminalTab[];
  /** Index of the active tab. */
  activeTabIndex: number;
  /** Called when the user clicks a tab. */
  onTabSelect: (index: number) => void;
  /** Called when the user closes a tab. */
  onTabClose: (index: number) => void;
  /** Called when the manager is closed (close button). */
  onClose: () => void;
  /**
   * Called when a tab's status changes (for parent state sync). Keyed by the
   * stable tab id so a status arriving after a tab shift cannot land on the
   * wrong tab.
   */
  onStatusChange: (tabId: string, status: TerminalStatus) => void;
  /**
   * Whether the workbench is folded to its pill. Owned by the provider so that opening a terminal or a remote
   * desktop from anywhere brings the workbench back; without it the manager keeps the state itself.
   */
  minimized?: boolean;
  onMinimizedChange?: (minimized: boolean) => void;
  /** Bumped by every open request, also one for a tab that is already active: focus goes to that tab. */
  openSeq?: number;
};

/**
 * Whether closing the tab ends a live shell: an SSH session that is connected. Its running programs (an editor,
 * a long job) die with it, so the close asks first — a misclick on a tab's × used to end them at once.
 */
export function closingEndsLiveShell(tab: Pick<SshTerminalTab, "kind" | "status"> | undefined): boolean {
  return Boolean(tab && (tab.kind ?? "ssh") === "ssh" && tab.status === "connected");
}

export function useTerminalSessions({ tabs, onTabClose, onClose }: SshTerminalManagerProps) {
  const [confirmCloseAll, setConfirmCloseAll] = useState(false);
  // A connected SSH tab whose close waits for a confirmation (by id: the tabs may shift meanwhile).
  const [confirmCloseTabId, setConfirmCloseTabId] = useState<string | null>(null);
  // Closing a tab or the manager on purpose ends those shells; an unmount for
  // any other reason (navigation, reload) leaves them resumable.
  const panelHandles = useRef(new Map<string, SshTerminalPanelHandle | RemoteDesktopPanelHandle>());
  const [resumeForTab] = useState(createTerminalResumeGroup);
  const closeTab = useCallback((index: number) => {
    const tab = tabs[index];
    if (tab) panelHandles.current.get(tab.id)?.endSession();
    onTabClose(index);
  }, [tabs, onTabClose]);
  /** The × of a tab and the close button of its panel: a live shell is closed only once the user confirms it. */
  const requestCloseTab = useCallback((index: number) => {
    const tab = tabs[index];
    if (closingEndsLiveShell(tab)) setConfirmCloseTabId(tab!.id);
    else closeTab(index);
  }, [tabs, closeTab]);
  const confirmCloseIndex = confirmCloseTabId ? tabs.findIndex((tab) => tab.id === confirmCloseTabId) : -1;
  const confirmCloseTab = confirmCloseIndex >= 0 ? tabs[confirmCloseIndex] : undefined;
  const closeAll = useCallback(() => {
    for (const tab of tabs) panelHandles.current.get(tab.id)?.endSession();
    onClose();
  }, [tabs, onClose]);

  function requestCloseAll() {
    if (tabs.length > 1) setConfirmCloseAll(true);
    else if (closingEndsLiveShell(tabs[0])) setConfirmCloseTabId(tabs[0]!.id);
    else closeAll();
  }

  function registerPanel(tab: SshTerminalTab, handle: SshTerminalPanelHandle | RemoteDesktopPanelHandle | null) {
    if (!handle) {
      panelHandles.current.delete(tab.id);
      return;
    }
    panelHandles.current.set(tab.id, handle);
  }

  return {
    requestCloseTab, requestCloseAll, registerPanel, closeTab, resumeForTab,
    confirmCloseAll, setConfirmCloseAll, closeAll, confirmCloseTab, confirmCloseIndex, setConfirmCloseTabId,
  };
}

type Sessions = ReturnType<typeof useTerminalSessions>;

export function TerminalCloseDialogs({ sessions, tabs }: { sessions: Sessions; tabs: SshTerminalTab[] }) {
  const { t } = useI18n();
  const {
    confirmCloseAll, setConfirmCloseAll, closeAll, confirmCloseTab, confirmCloseIndex, setConfirmCloseTabId, closeTab,
  } = sessions;
  return (
    <>
      <ConfirmDialog
        open={confirmCloseAll && tabs.length > 1}
        title={t("sshTerminalManager.closeAllTitle")}
        description={t("sshTerminalManager.closeAllDescription", { count: tabs.length })}
        confirmLabel={t("sshTerminalManager.closeAllConfirm")}
        cancelLabel={t("common.cancel")}
        onConfirm={() => {
          setConfirmCloseAll(false);
          closeAll();
        }}
        onCancel={() => setConfirmCloseAll(false)}
      />
      <ConfirmDialog
        open={Boolean(confirmCloseTab)}
        title={t("sshTerminalManager.closeConnectedTitle", { serverName: confirmCloseTab?.serverName ?? "" })}
        description={t("sshTerminalManager.closeConnectedDescription")}
        confirmLabel={t("sshTerminalManager.closeConnectedConfirm")}
        cancelLabel={t("common.cancel")}
        onConfirm={() => {
          setConfirmCloseTabId(null);
          if (confirmCloseIndex >= 0) closeTab(confirmCloseIndex);
        }}
        onCancel={() => setConfirmCloseTabId(null)}
      />
    </>
  );
}

type PanelProps = Pick<SshTerminalManagerProps, "tabs" | "activeTabIndex" | "onStatusChange"> & {
  sessions: Sessions;
  minimized: boolean;
  fullscreen: boolean;
  toggleFullscreen: () => void;
};

export function TerminalPanels({
  tabs, activeTabIndex, onStatusChange, sessions, minimized, fullscreen, toggleFullscreen,
}: PanelProps) {
  const { registerPanel, requestCloseTab, closeTab } = sessions;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {tabs.map((tab, i) => {
        const shared = {
          serverId: tab.serverId,
          serverName: tab.serverName,
          host: tab.host,
          visible: !minimized && i === activeTabIndex,
          fullscreen,
          onToggleFullscreen: toggleFullscreen,
          onStatusChange: (status: TerminalStatus) => onStatusChange(tab.id, status),
        };
        return (
          <div key={tab.id} className="contents" data-terminal-active={i === activeTabIndex ? "true" : undefined}>
            {tab.kind === "rdp" ? (
              <RemoteDesktopPanel
                {...shared}
                ref={(handle) => registerPanel(tab, handle)}
                onClose={() => closeTab(i)}
              />
            ) : (
              <SshTerminalPanel
                {...shared}
                resumeForTab={sessions.resumeForTab}
                tabId={tab.id}
                freshSession={tab.freshSession}
                ref={(handle) => registerPanel(tab, handle)}
                operatingSystem={tab.operatingSystem ?? "LINUX"}
                onCloseRequest={() => requestCloseTab(i)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

type TabBarProps = Pick<SshTerminalManagerProps, "tabs" | "activeTabIndex" | "onTabSelect"> & {
  compact: boolean;
  requestCloseTab: (index: number) => void;
  /** The workbench's own controls (fold, close all), at the row's end beside the tabs. */
  actions?: ReactNode;
};

export function TerminalTabBar({ tabs, activeTabIndex, onTabSelect, compact, requestCloseTab, actions }: TabBarProps) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "flex shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] light:border-[var(--border)] bg-[var(--surface-subtle)] light:bg-[var(--surface)] px-2",
        compact ? "py-0.5" : "py-1",
      )}
    >
    <div
      className="flex min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto"
      role="tablist"
      aria-label={t("sshTerminalManager.title")}
      data-testid={compact ? "ssh-terminal-fullscreen-tabs" : undefined}
    >
      {tabs.map((tab, i) => {
        const isActive = i === activeTabIndex;
        const statusColor =
          tab.status === "connected"
            ? "bg-[var(--success)]"
            : tab.status === "connecting"
              ? "bg-[var(--warning)]"
              : "bg-[var(--danger)]";
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onTabSelect(i)}
            onKeyDown={(e) => {
              // Only act when the tab itself has focus — the close
              // button inside handles its own activation.
              if (e.target !== e.currentTarget) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onTabSelect(i);
                return;
              }
              // Roving focus: arrows move between adjacent tabs.
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                const tablist = e.currentTarget.parentElement;
                if (!tablist) return;
                const tabEls = Array.from(tablist.querySelectorAll<HTMLElement>('[role="tab"]'));
                const current = tabEls.indexOf(e.currentTarget);
                if (current === -1 || tabEls.length === 0) return;
                const delta = e.key === "ArrowRight" ? 1 : -1;
                tabEls[(current + delta + tabEls.length) % tabEls.length]?.focus();
              }
            }}
            className={cn(
              "group flex shrink-0 cursor-pointer items-center gap-2 rounded-lg px-3 text-xs transition",
              compact ? "py-1" : "py-2",
              isActive
                ? "bg-[var(--surface-elevated)] light:bg-[var(--surface-hover)] text-[var(--text-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] light:hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]",
            )}
          >
            <span className={`h-2 w-2 shrink-0 rounded-full ${statusColor}`} aria-hidden="true" />
            {tab.kind === "rdp" && <span className="shrink-0 text-[10px] font-semibold text-[var(--text-muted)]">RDP</span>}
            <span className="max-w-[160px] truncate font-medium">{tab.serverName}</span>
            {tab.sessionOrdinal ? (
              <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1 text-[10px] font-semibold text-[var(--text-muted)]" aria-label={t("sshTerminalManager.sessionOrdinal", { n: tab.sessionOrdinal })} data-testid="ssh-terminal-session-ordinal">
                {tab.sessionOrdinal}
              </span>
            ) : null}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                requestCloseTab(i);
              }}
              aria-label={t("sshTerminalManager.closeTab", { serverName: tab.serverName })}
              className={cn(
                "ml-1 shrink-0 rounded text-[var(--text-muted)] opacity-100 transition hover:bg-[var(--surface-elevated)] light:hover:bg-[var(--surface-hover)] hover:text-[var(--danger)] sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100",
                compact ? "min-h-8 min-w-8 p-1" : "min-h-11 min-w-11 p-1.5",
              )}
            >
              <X size={16} aria-hidden />
            </button>
          </div>
        );
      })}
    </div>
    {actions}
    </div>
  );
}
