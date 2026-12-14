"use client";

import { X } from "@/components/icons";

import { useI18n } from "@/lib/i18n/use-locale";
import { cn } from "@/lib/ui/cn";
import { ActionButton } from "@/components/action-button";
import {
	TerminalCloseDialogs, TerminalPanels, TerminalTabBar, useTerminalSessions, type SshTerminalManagerProps,
} from "./ssh-terminal-tabs";
import { useTerminalWorkbench } from "./use-ssh-terminal-workbench";

export { closingEndsLiveShell, type SshTerminalManagerProps, type SshTerminalTab } from "./ssh-terminal-tabs";

/** Keep the panels mounted while the floating workbench folds or enters full screen. */
export function SshTerminalManager(props: SshTerminalManagerProps) {
	const { tabs, activeTabIndex, onTabSelect, onTabClose, onStatusChange } = props;
	const { t } = useI18n();
	const sessions = useTerminalSessions(props);
	const {
		minimized, setMinimized, workbenchRef, fullscreen, toggleFullscreen, fullscreenStyle,
		handleMobileDragStart, handleMobileDragMove, handleMobileDragEnd,
	} = useTerminalWorkbench(props);

	if (tabs.length === 0) return null;
	const connectedCount = tabs.filter((tab) => tab.status === "connected").length;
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
								onClick={sessions.requestCloseAll}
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

				{(!fullscreen || tabs.length > 1) && (
					<TerminalTabBar
						tabs={tabs}
						activeTabIndex={activeTabIndex}
						compact={fullscreen}
						onTabSelect={onTabSelect}
						requestCloseTab={sessions.requestCloseTab}
					/>
				)}
				<TerminalPanels
					tabs={tabs}
					activeTabIndex={activeTabIndex}
					onTabClose={onTabClose}
					onStatusChange={onStatusChange}
					sessions={sessions}
					minimized={minimized}
					fullscreen={fullscreen}
					toggleFullscreen={toggleFullscreen}
				/>
			</div>
			<TerminalCloseDialogs sessions={sessions} tabs={tabs} />
		</div>
	);
}
