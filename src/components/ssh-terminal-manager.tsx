"use client";

import { X } from "@/components/icons";

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { cn } from "@/lib/ui/cn";
import { SshTerminalPanel, type SshTerminalPanelHandle, type TerminalStatus } from "@/components/ssh-terminal-panel";
import { RemoteDesktopPanel, type RemoteDesktopPanelHandle } from "@/components/remote-desktop-panel";
import { useVisualViewportBox } from "@/components/ssh-terminal-viewport";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { SshTerminalOperatingSystem } from "@/components/ssh-terminal-types";
import { sshTerminalResumeStore } from "@/components/ssh-terminal-keep-alive";

/**
 * Whether closing the tab ends a live shell: an SSH session that is connected. Its running programs (an editor,
 * a long job) die with it, so the close asks first — a misclick on a tab's × used to end them at once.
 */
export function closingEndsLiveShell(tab: Pick<SshTerminalTab, "kind" | "status"> | undefined): boolean {
	return Boolean(tab && (tab.kind ?? "ssh") === "ssh" && tab.status === "connected");
}

/* ------------------------------------------------------------------ */
/* SshTerminalManager — multi-tab SSH terminal floating workbench     */
/*                                                                    */
/* Key design decisions:                                               */
/* - NOT a modal dialog: no focus trap, no backdrop                    */
/* - Minimizable: collapses to a small pill at bottom-right            */
/* - CRITICAL: minimize must NOT unmount SshTerminalPanel — that would */
/*   dispose xterm + close WebSockets. Keep panels mounted; only hide  */
/*   the expanded chrome with CSS when minimized.                      */
/* - Escape closes the active tab (not all tabs) when expanded         */
/* - Full screen: the active terminal takes the whole viewport (title,  */
/*   tab bar and search bar hidden) and the browser's own full screen   */
/*   is requested where it exists; on a phone the box follows the       */
/*   visual viewport so the on-screen keyboard never covers the prompt  */
/* ------------------------------------------------------------------ */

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

export function SshTerminalManager({
	tabs,
	activeTabIndex,
	onTabSelect,
	onTabClose,
	onClose,
	onStatusChange,
	minimized: controlledMinimized,
	onMinimizedChange,
	openSeq = 0,
}: SshTerminalManagerProps) {
	const { t } = useI18n();
	const [localMinimized, setLocalMinimized] = useState(false);
	const minimized = controlledMinimized ?? localMinimized;
	const setMinimized = useCallback((next: boolean | ((current: boolean) => boolean)) => {
		const value = typeof next === "function" ? next(minimized) : next;
		if (onMinimizedChange) onMinimizedChange(value);
		else setLocalMinimized(value);
	}, [minimized, onMinimizedChange]);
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
	const [confirmCloseAll, setConfirmCloseAll] = useState(false);
	// A connected SSH tab whose close waits for a confirmation (by id: the tabs may shift meanwhile).
	const [confirmCloseTabId, setConfirmCloseTabId] = useState<string | null>(null);
	// Closing a tab or the manager on purpose ends those shells; an unmount for
	// any other reason (navigation, reload) leaves them resumable.
	const panelHandles = useRef(new Map<string, SshTerminalPanelHandle | RemoteDesktopPanelHandle>());
	// "New session" tabs whose server's stored resume id was set aside before their shell connected.
	const freshSessionsPrepared = useRef(new Set<string>());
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
	const [mobileHeight, setMobileHeight] = useState<number | null>(null);
	const dragStateRef = useRef<{ startY: number; startHeight: number } | null>(null);
	const [fullscreen, setFullscreen] = useState(false);
	// Whether the browser granted its own full screen for our mode; iOS Safari
	// has no Fullscreen API for a page, so the mode then lives in CSS alone.
	const browserFullscreenRef = useRef(false);
	const viewportBox = useVisualViewportBox();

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

	// ── Keyboard shortcuts ──────────────────────────────────────
	// Escape → close active tab (NOT all tabs)
	// Ctrl/Cmd+Tab → cycle tabs
	// Ctrl/Cmd+M → toggle minimize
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
			// terminal, an editor, a search box (A3-04: Ctrl+M used to steal the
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
				setMinimized((m) => !m);
				return;
			}

			// Escape: leave full screen, else fold the workbench away — only if
			// expanded AND the user is not typing into an editable field
			// (terminal xterm textarea, search boxes, etc.). It never ends a
			// shell: closing a tab is an explicit click (A3-05).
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

	if (tabs.length === 0) return null;
	const connectedCount = tabs.filter((tab) => tab.status === "connected").length;
	// Full screen sizes the box to the visible area: on a phone that is what
	// remains above the on-screen keyboard, and the box is moved down to where
	// the visual viewport sits when the browser has scrolled the page.
	const fullscreenStyle = fullscreen && viewportBox
		? {
			height: `${viewportBox.height}px`,
			transform: viewportBox.offsetTop > 0 ? `translateY(${viewportBox.offsetTop}px)` : undefined,
		}
		: { height: !fullscreen && mobileHeight ? `${mobileHeight}px` : undefined };

	const tabBar = (compact: boolean) => (
		<div
			className={cn(
				"flex shrink-0 items-stretch gap-0.5 overflow-x-auto border-b border-[var(--border-subtle)] light:border-[var(--border)] bg-[var(--surface-subtle)] light:bg-[var(--surface)] px-2",
				compact ? "py-0.5" : "py-1",
			)}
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
	);

	return (
		<div
			className={cn(
				"pointer-events-none fixed inset-0 z-[var(--z-modal)] flex justify-end",
				// The minimized pill keeps its corner even while full screen is on.
				fullscreen && !minimized ? "items-start" : "items-end sm:inset-x-4 sm:inset-y-auto sm:bottom-4",
			)}
			data-fullscreen={fullscreen && !minimized ? "true" : undefined}
		>
			{/* Minimized pill — sessions stay mounted below, only chrome swaps */}
			{minimized && (
				<button
					type="button"
					onClick={() => setMinimized(false)}
					className="pointer-events-auto flex items-center gap-2 rounded-full border border-[var(--border-subtle)] light:border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-xs text-[var(--text-primary)] shadow-2xl transition hover:bg-[var(--surface-elevated)] light:hover:bg-[var(--surface-hover)]"
					aria-label={t("sshTerminalManager.title")}
					data-testid="ssh-terminal-minimized-pill"
				>
					<span className="flex h-2 w-2 rounded-full bg-[var(--success)]" aria-hidden />
					<span className="font-medium">
						{t("sshTerminalManager.tabCount", { count: tabs.length })}
					</span>
					{connectedCount > 0 && (
						<span className="text-[var(--success)]">
							{connectedCount} ●
						</span>
					)}
					<span className="text-[var(--text-muted)]">⤢ {t("sshTerminalManager.expand")}</span>
				</button>
			)}

			{/* Expanded workbench — hidden via CSS when minimized so panels never unmount */}
			<div
				ref={workbenchRef}
				role="region"
				data-ssh-terminal-dialog="true"
				data-mobile-fullscreen="true"
				aria-labelledby="ssh-terminal-manager-title"
				aria-hidden={minimized}
				style={{
					backgroundColor: "var(--surface)",
					borderColor: "var(--border)",
					color: "var(--text-primary)",
					...fullscreenStyle,
					// Keep in DOM when minimized so WebSockets / xterm stay alive.
					// display:none is enough; panels already use display for tab visibility.
					display: minimized ? "none" : "flex",
				}}
				className={cn(
					"pointer-events-auto flex min-h-0 w-full flex-col overflow-hidden border border-[var(--border-subtle)] light:border-[var(--border)] bg-[var(--surface)] pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] text-[var(--text-primary)] shadow-2xl",
					fullscreen
						? "h-[100dvh] max-h-none max-w-none rounded-none"
						// A definite height: the terminal fills what the chrome leaves
						// and is fitted to exactly that (an auto height clamped by a
						// max-height let the grid outgrow the visible box).
						: "h-[100dvh] max-h-[100dvh] max-w-5xl rounded-none sm:h-[72vh] sm:rounded-3xl sm:pt-0",
				)}
			>
				{!fullscreen && (
					<div
						className="flex h-6 shrink-0 touch-none select-none items-center justify-center sm:hidden"
						onPointerDown={handleMobileDragStart}
						onPointerMove={handleMobileDragMove}
						onPointerUp={handleMobileDragEnd}
						onPointerCancel={handleMobileDragEnd}
						role="separator"
						aria-orientation="horizontal"
						aria-label={t("sshTerminalManager.resizeHandle")}
						data-testid="ssh-terminal-mobile-resize-handle"
					>
						<span className="h-1 w-12 rounded-full bg-[var(--border-strong)]" aria-hidden="true" />
					</div>
				)}
				{/* Title bar + tab bar + controls; full screen keeps only the panel's strip */}
				{!fullscreen && (
					<div className="flex items-center justify-between border-b border-[var(--border-subtle)] light:border-[var(--border)] px-4 py-2.5">
						<div className="flex items-center gap-2">
							<h3 id="ssh-terminal-manager-title" className="ui-title-group">
								{t("sshTerminalManager.title")}
							</h3>
							<span className="rounded-full bg-[var(--surface-subtle)] light:bg-[var(--surface-hover)] px-2 py-0.5 text-xs text-[var(--text-secondary)]">
								{t("sshTerminalManager.tabCount", { count: tabs.length })}
							</span>
						</div>
						<div className="flex items-center gap-1">
							<button
								type="button"
								onClick={() => setMinimized(true)}
								aria-label={t("sshTerminalManager.minimize")}
								className="min-h-9 min-w-9 rounded-lg border border-[var(--border-subtle)] light:border-[var(--border)] bg-[var(--surface-subtle)] light:bg-[var(--surface)] px-3 py-1.5 text-xs text-[var(--text-secondary)] light:text-[var(--text-muted)] transition hover:bg-[var(--surface-elevated)] light:hover:bg-[var(--surface-hover)]/50"
								title={t("sshTerminalManager.minimize")}
								data-testid="ssh-terminal-minimize"
							>
								▬
							</button>
							<ActionButton variant="secondary"
								onClick={() => {
									// The X kills every session at once — one misclick
									// (especially on mobile) must not drop every PTY.
									// Escape intentionally closes only the active tab.
									if (tabs.length > 1) setConfirmCloseAll(true);
									// A single live shell is asked about too: its programs end with it.
									else if (closingEndsLiveShell(tabs[0])) setConfirmCloseTabId(tabs[0]!.id);
									else closeAll();
								}}
								aria-label={t("sshTerminalModal.ariaClose")}
								title={t("sshTerminalModal.close")}
								size="sm"
								square
							>
								<X size={16} aria-hidden />
							</ActionButton>
						</div>
					</div>

				)}

				{/* Tab bar. Full screen hides it with the title bar — it then left no
				    way to switch sessions (browsers keep Ctrl+Tab for their own tabs),
				    so with several sessions a compact strip stays. */}
				{fullscreen ? tabs.length > 1 && tabBar(true) : tabBar(false)}

				{/* Terminal panels — always mounted; only active tab is visible.
				    Minimize does NOT unmount these (keeps WebSocket + xterm alive). */}
				<div className="flex min-h-0 flex-1 flex-col">
					{tabs.map((tab, i) => <div key={tab.id} className="contents" data-terminal-active={i === activeTabIndex ? "true" : undefined}>{tab.kind === "rdp" ? (
						<RemoteDesktopPanel
							ref={(handle) => {
								if (handle) panelHandles.current.set(tab.id, handle);
								else panelHandles.current.delete(tab.id);
							}}
							serverId={tab.serverId}
							serverName={tab.serverName}
							host={tab.host}
							visible={!minimized && i === activeTabIndex}
							fullscreen={fullscreen}
							onToggleFullscreen={toggleFullscreen}
							onClose={() => closeTab(i)}
							onStatusChange={(status) => onStatusChange(tab.id, status)}
						/>
					) : (
						<SshTerminalPanel
							ref={(handle) => {
								if (handle) {
									// Before this panel's connection reads the stored resume id (after its terminal has
									// loaded): a "New session" starts its own shell instead of taking over the other
									// tab's. That tab keeps its id in memory and reconnects to its own shell.
									if (tab.freshSession && !freshSessionsPrepared.current.has(tab.id)) {
										freshSessionsPrepared.current.add(tab.id);
										sshTerminalResumeStore(tab.serverId).save(null);
									}
									panelHandles.current.set(tab.id, handle);
								} else {
									panelHandles.current.delete(tab.id);
								}
							}}
							serverId={tab.serverId}
							serverName={tab.serverName}
							host={tab.host}
							operatingSystem={tab.operatingSystem}
							// When manager is minimized, treat all as not "visible" for
							// layout fit only — connection lifecycle ignores `visible`.
							visible={!minimized && i === activeTabIndex}
							fullscreen={fullscreen}
							onToggleFullscreen={toggleFullscreen}
							onClose={() => onTabClose(i)}
							// The panel's own close button asks like the tab's ×: a connected shell ends only once the
							// user confirmed it (closeTab then ends it through the panel's handle).
							onCloseRequest={() => requestCloseTab(i)}
							onStatusChange={(status) => onStatusChange(tab.id, status)}
						/>
					)}</div>)}
				</div>
			</div>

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
		</div>
	);
}
