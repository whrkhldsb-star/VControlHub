"use client";

import { useEffect, useRef, useState } from "react";

import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { RefreshCw } from "@/components/icons";
import { EmptyState, ListPanel, ListRow } from "@/components/page-shell";
import { StatusBadge } from "@/components/status-badge";
import { Badge, Notice } from "@/components/ui-primitives";
import { formatDateTime } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";

import type { AlertIncident } from "./alert-rule-types";
import { incidentDetail, incidentTitle } from "./incident-labels";

type Props = {
	incidents: AlertIncident[];
	incidentsLoading: boolean;
	/** The first list has arrived: only then can an incident be said to be missing from it. */
	incidentsLoaded?: boolean;
	busyAction: string | null;
	loadIncidents: () => Promise<void>;
	ackIncident: (incidentId: string, openedAt: string) => Promise<void>;
	/** Close an incident by hand. Absent: the list offers no such action. */
	resolveIncident?: (incidentId: string, openedAt: string) => Promise<void>;
	/** More incidents than the first page: the list used to stop at 100. */
	hasMore?: boolean;
	loadingMore?: boolean;
	loadMore?: () => Promise<void>;
	/** The incident an alert notification linked to (`/alert-rules?incident=<id>`). */
	focusIncidentId?: string | null;
};

/** How many unresolved incidents are listed before "show all". */
const COLLAPSED_COUNT = 20;

export function incidentRowId(incidentId: string) {
	return `alert-incident-${incidentId}`;
}

export function AlertIncidentsSection({
	incidents,
	incidentsLoading,
	incidentsLoaded = true,
	busyAction,
	loadIncidents,
	ackIncident,
	resolveIncident,
	hasMore = false,
	loadingMore = false,
	loadMore,
	focusIncidentId = null,
}: Props) {
	const { t, locale } = useI18n();
	/** The incident whose manual resolution is being confirmed. */
	const [pendingResolve, setPendingResolve] = useState<AlertIncident | null>(null);
	// Unresolved incidents beyond the first 20 were previously unreachable:
	// no pagination, no ack button — alerts could be silently missed. "Show all"
	// expands the remaining ones so every incident stays actionable.
	const [showAll, setShowAll] = useState(false);
	const [focusNoticeDismissed, setFocusNoticeDismissed] = useState(false);
	const unresolved = incidents.filter((i) => i.status !== "RESOLVED");
	// The linked incident is shown wherever it sits in the list, also below the fold of the first 20.
	const focusIndex = focusIncidentId ? unresolved.findIndex((i) => i.id === focusIncidentId) : -1;
	const expanded = showAll || focusIndex >= COLLAPSED_COUNT;
	const visible = expanded ? unresolved : unresolved.slice(0, COLLAPSED_COUNT);

	const resolvedCount = incidents.length - unresolved.length;

	// Once per link: a refresh of the list must not pull the page back to the row.
	const scrolledTo = useRef<string | null>(null);
	useEffect(() => {
		if (!focusIncidentId || focusIndex < 0 || scrolledTo.current === focusIncidentId) return;
		scrolledTo.current = focusIncidentId;
		document.getElementById(incidentRowId(focusIncidentId))?.scrollIntoView?.({ behavior: "smooth", block: "center" });
	}, [focusIncidentId, focusIndex]);

	// The link outlives the incident: say what became of it instead of showing a list without it.
	const focusedResolved = focusIncidentId && focusIndex < 0
		? incidents.find((i) => i.id === focusIncidentId && i.status === "RESOLVED") ?? null
		: null;
	const showFocusNotice = Boolean(focusIncidentId) && incidentsLoaded && focusIndex < 0 && !focusNoticeDismissed;

	return (
		<section id="incidents" aria-label={t("alertRulesPage.incidents.title")} className="scroll-mt-20">
			{showFocusNotice ? (
				<Notice
					tone="info"
					className="mb-3"
					data-testid="incident-focus-notice"
					onDismiss={() => setFocusNoticeDismissed(true)}
					dismissLabel={t("common.close")}
					title={t(focusedResolved ? "alertRulesPage.incidents.focusResolvedTitle" : hasMore ? "alertRulesPage.incidents.loadMore" : "alertRulesPage.incidents.focusMissingTitle")}
				>
					{focusedResolved
						? t(focusedResolved.resolvedAt ? "alertRulesPage.incidents.focusResolvedAt" : "alertRulesPage.incidents.focusResolved", {
								title: incidentTitle(focusedResolved, t),
								date: focusedResolved.resolvedAt ? formatDateTime(focusedResolved.resolvedAt, locale) : "",
							})
						: t(hasMore ? "alertRulesPage.incidents.focusMore" : "alertRulesPage.incidents.focusMissing")}
				</Notice>
			) : null}
			<ListPanel
				title={t("alertRulesPage.incidents.title")}
				count={unresolved.length > 0 ? unresolved.length : undefined}
				actions={
					<ActionButton
						size="sm"
						variant="ghost"
						icon={<RefreshCw size={14} aria-hidden />}
						loading={incidentsLoading}
						onClick={() => void loadIncidents()}
					>
						{t("alertRulesPage.incidents.refresh")}
					</ActionButton>
				}
				empty={
					unresolved.length === 0 ? (
						<EmptyState>
							{t("alertRulesPage.incidents.emptyWithResolved", { count: resolvedCount })}
						</EmptyState>
					) : undefined
				}
			>
				{visible.map((incident) => {
					const focused = incident.id === focusIncidentId;
					const openedAt = formatDateTime(incident.createdAt, locale);
					// Only the owner of the rule may acknowledge: a customer's click on a platform rule's
					// incident always answered "not found".
					const managedByPlatform = incident.canAcknowledge === false;
					return (
						<ListRow
							key={incident.id}
							className={`flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between${focused ? " bg-[var(--accent-bg)] ring-1 ring-inset ring-[var(--accent)]" : ""}`}
						>
							<div
								id={incidentRowId(incident.id)}
								data-incident-focused={focused ? "" : undefined}
								aria-current={focused ? "true" : undefined}
								className="min-w-0 scroll-mt-24"
							>
								<div className="flex flex-wrap items-center gap-2">
									<StatusBadge tone={incident.status === "ACKNOWLEDGED" ? "warning" : "danger"}>
										{t("alertRulesPage.incidents.level", { level: incident.level })}
									</StatusBadge>
									<span className="text-sm font-medium text-[var(--text-primary)]">{incidentTitle(incident, t)}</span>
									<span className="text-xs text-[var(--text-muted)]">
										{incident.status === "ACKNOWLEDGED"
											? t("alertRulesPage.incidents.acked")
											: t("alertRulesPage.incidents.open")}
									</span>
									<span className="text-xs text-[var(--text-muted)]">
										{incident.acknowledgedAt
											? t("alertRulesPage.incidents.openedAndAckedAt", { openedAt, ackedAt: formatDateTime(incident.acknowledgedAt, locale) })
											: t("alertRulesPage.incidents.openedAt", { date: openedAt })}
									</span>
									{managedByPlatform ? (
										<Badge title={t("alertRulesPage.incidents.managedByPlatformHint")}>
											{t("alertRulesPage.incidents.managedByPlatform")}
										</Badge>
									) : null}
								</div>
								<p className="mt-1 truncate text-xs text-[var(--text-secondary)]">{incidentDetail(incident, t)}</p>
								{/* An acknowledged incident has been seen by a person: its unsent channels are no longer waited for. */}
								{incident.status === "OPEN" && incident.pendingNotifyChannels?.length ? (
									<p className="mt-1 text-xs text-[var(--warning)]" title={incident.lastNotifyError ?? undefined}>
										{t(incident.nextNotifyAt ? "alertRulesPage.incidents.notifyRetrying" : "alertRulesPage.incidents.notifyFailed", {
											channels: incident.pendingNotifyChannels.join(t("common.listSeparator")),
										})}
									</p>
								) : null}
							</div>
							{!managedByPlatform && (incident.status === "OPEN" || resolveIncident) ? (
								<div className="flex shrink-0 flex-wrap gap-2">
									{incident.status === "OPEN" ? (
										<ActionButton
											size="sm"
											variant="secondary"
											loading={busyAction === `ack:${incident.id}`}
											onClick={() => void ackIncident(incident.id, incident.createdAt)}
										>
											{t("alertRulesPage.incidents.ack")}
										</ActionButton>
									) : null}
									{resolveIncident ? (
										<ActionButton
											size="sm"
											variant="ghost"
											loading={busyAction === `resolve:${incident.id}`}
											onClick={() => setPendingResolve(incident)}
										>
											{t("alertRulesPage.incidents.resolve")}
										</ActionButton>
									) : null}
								</div>
							) : null}
						</ListRow>
					);
				})}
				{(expanded || unresolved.length <= COLLAPSED_COUNT) && hasMore && loadMore ? (
					<button
						type="button"
						onClick={() => void loadMore()}
						disabled={loadingMore}
						className="w-full px-4 py-2.5 text-center text-xs font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
					>
						{loadingMore ? t("alertRulesPage.incidents.loadingMore") : t("alertRulesPage.incidents.loadMore")}
					</button>
				) : null}
				{!expanded && unresolved.length > COLLAPSED_COUNT ? (
					<button
						type="button"
						onClick={() => setShowAll(true)}
						className="w-full px-4 py-2.5 text-center text-xs font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
					>
						{t("alertRulesPage.incidents.showAll", { count: unresolved.length - COLLAPSED_COUNT })}
					</button>
				) : null}
			</ListPanel>
			{resolveIncident ? (
				<ConfirmDialog
					open={pendingResolve !== null}
					title={t("alertRulesPage.incidents.resolveTitle")}
					description={pendingResolve ? t("alertRulesPage.incidents.resolveDesc", { title: incidentTitle(pendingResolve, t) }) : undefined}
					cancelLabel={t("common.cancel")}
					confirmLabel={t("alertRulesPage.incidents.resolve")}
					busy={pendingResolve !== null && busyAction === `resolve:${pendingResolve.id}`}
					onCancel={() => setPendingResolve(null)}
					onConfirm={() => {
						const target = pendingResolve;
						if (!target) return;
						void resolveIncident(target.id, target.createdAt).finally(() => setPendingResolve(null));
					}}
				/>
			) : null}
		</section>
	);
}
