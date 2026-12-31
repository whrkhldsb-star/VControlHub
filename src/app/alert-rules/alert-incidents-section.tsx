"use client";

import { useEffect, useRef, useState } from "react";

import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { RefreshCw } from "@/components/icons";
import { EmptyState, ListPanel, ListRow, ToggleChip } from "@/components/page-shell";
import { RowActionsMenu } from "@/components/row-actions-menu";
import { StatusBadge } from "@/components/status-badge";
import { MenuItem } from "@/components/ui/menu";
import { Badge, Notice } from "@/components/ui-primitives";
import { formatDateTime } from "@/lib/datetime/format";
import { useI18n } from "@/lib/i18n/use-locale";
import { nodeStatusHref, operationTaskHref, serverDetailsHref, serverServicesHref } from "@/lib/ui/deep-links";

import type { AlertIncident } from "@/lib/alert/incident-dto";
import { incidentDetail, incidentTitle } from "@/lib/alert/incident-labels";

type Props = {
  incidents: AlertIncident[];
  canReadServers?: boolean;
  canReadHealth?: boolean;
  closed?: boolean;
  onStatusChange?: (status: "ACTIVE" | "RESOLVED") => void;
  incidentsLoading: boolean;
  /** The first list has arrived: only then can an incident be said to be missing from it. */
  incidentsLoaded?: boolean;
  busyAction: string | null;
  loadIncidents: () => Promise<void>;
  ackIncident: (incidentId: string, openedAt: string) => Promise<void>;
  /** Close an incident by hand. Absent: the list offers no such action. */
  resolveIncident?: (incidentId: string, openedAt: string) => Promise<void>;
  /** What takes an incident's server out of its rule; undefined where this reader may not change the rule. */
  leaveOut?: (incident: AlertIncident) => (() => void) | undefined;
  /** More incidents than the first page: the list used to stop at 100. */
  hasMore?: boolean;
  loadingMore?: boolean;
  loadMore?: () => Promise<void>;
  /** The incident an alert notification linked to (`/alert-rules?incident=<id>`). */
  focusIncidentId?: string | null;
};

/** How many matching groups are listed before "show all". */
const COLLAPSED_COUNT = 20;

export function incidentRowId(incidentId: string) {
  return `alert-incident-${incidentId}`;
}

export function AlertIncidentsSection({
  incidents,
  canReadServers = false,
  canReadHealth = false,
  incidentsLoading,
  incidentsLoaded = true,
  busyAction,
  loadIncidents,
  ackIncident,
  resolveIncident,
  leaveOut,
  hasMore = false,
  loadingMore = false,
  loadMore,
  focusIncidentId = null,
  closed = incidents.some(i => i.id === focusIncidentId && i.status === "RESOLVED"),
  onStatusChange,
}: Props) {
  const { t } = useI18n();
  /** The incident whose manual resolution is being confirmed. */
  const [pendingResolve, setPendingResolve] = useState<AlertIncident | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [focusNoticeDismissed, setFocusNoticeDismissed] = useState(false);
  const matching = groupIncidents(incidents.filter(i => (i.status === "RESOLVED") === closed));
  // The linked incident is shown wherever it sits in the list, also below the fold of the first 20.
  const focusIndex = focusIncidentId ? matching.findIndex(group => group.rows.some(row => row.id === focusIncidentId)) : -1;
  const expanded = showAll || focusIndex >= COLLAPSED_COUNT;
  const visible = expanded ? matching : matching.slice(0, COLLAPSED_COUNT);

  // Once per link: a refresh of the list must not pull the page back to the row.
  const scrolledTo = useRef<string | null>(null);
  useEffect(() => {
    if (!focusIncidentId || focusIndex < 0 || scrolledTo.current === focusIncidentId) return;
    scrolledTo.current = focusIncidentId;
    document.getElementById(incidentRowId(focusIncidentId))?.scrollIntoView?.({ behavior: "smooth", block: "center" });
  }, [focusIncidentId, focusIndex]);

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
          title={t("alertRulesPage.incidents.focusMissingTitle")}
        >
          {t("alertRulesPage.incidents.focusMissing")}
        </Notice>
      ) : null}
      <div className="mb-3 flex gap-2">
        <ToggleChip active={!closed} onClick={() => onStatusChange?.("ACTIVE")}>{t("alertRulesPage.incidents.active")}</ToggleChip>
        <ToggleChip active={closed} onClick={() => onStatusChange?.("RESOLVED")}>{t("alertRulesPage.incidents.focusResolvedTitle")}</ToggleChip>
      </div>
      <ListPanel
        title={t("alertRulesPage.incidents.title")}
        count={matching.length > 0 ? t("alertRulesPage.incidents.groupCount", { count: matching.length }) : undefined}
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
          !incidentsLoading && incidentsLoaded && matching.length === 0 ? (
            <EmptyState>
              {t(closed ? "alertRulesPage.incidents.emptyClosed" : "alertRulesPage.incidents.emptyWithResolved")}
            </EmptyState>
          ) : undefined
        }
      >
        {visible.map(({ key, rows }) => (
          <div key={key}>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 pt-3 sm:px-5">
              <h3 className="ui-title-group min-w-0 break-words">{incidentTitle(rows[0]!, t)}</h3>
              <IncidentLinks incident={rows[0]!} canReadServers={canReadServers} canReadHealth={canReadHealth} />
            </div>
            {rows.map(incident => (
              <IncidentRow
                key={incident.id}
                incident={incident}
                focused={incident.id === focusIncidentId}
                busyAction={busyAction}
                ackIncident={ackIncident}
                resolveIncident={resolveIncident ? setPendingResolve : undefined}
                leaveOut={leaveOut?.(incident)}
              />
            ))}
          </div>
        ))}
        {(expanded || matching.length <= COLLAPSED_COUNT) && hasMore && loadMore ? (
          <button
            type="button"
            onClick={() => void loadMore()}
            disabled={loadingMore}
            className="w-full px-4 py-2.5 text-center text-xs font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
          >
            {loadingMore ? t("alertRulesPage.incidents.loadingMore") : t("alertRulesPage.incidents.loadMore")}
          </button>
        ) : null}
        {!expanded && matching.length > COLLAPSED_COUNT ? (
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="w-full px-4 py-2.5 text-center text-xs font-medium text-[var(--text-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            {t("alertRulesPage.incidents.showAll", { count: matching.length - COLLAPSED_COUNT })}
          </button>
        ) : null}
      </ListPanel>
      {resolveIncident ? (
        <ConfirmDialog
          open={pendingResolve !== null}
          title={t("alertRulesPage.incidents.resolveTitle")}
          description={pendingResolve ? t("alertRulesPage.incidents.resolveDesc", { title: [incidentTitle(pendingResolve, t), ruleOwner(pendingResolve, t), pendingResolve.ruleName].filter(Boolean).join(" · ") }) : undefined}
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

/** Rules in a group share the host and metric, so the operator needs just one set of links. */
function IncidentLinks({ incident: { serverId, metric }, canReadServers, canReadHealth }: Pick<Props, "canReadServers" | "canReadHealth"> & {
  incident: AlertIncident;
}) {
  const { t } = useI18n();
  if (!serverId || (!canReadServers && !canReadHealth)) return null;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {canReadServers && metric === "service_down" ? (
        <ButtonLink size="xs" variant="ghost" href={serverServicesHref(serverId)}>{t("alertRulesPage.incidents.openServices")}</ButtonLink>
      ) : null}
      {canReadServers ? (
        <ButtonLink size="xs" variant="ghost" href={serverDetailsHref(serverId)}>{t("alertRulesPage.incidents.diagnose")}</ButtonLink>
      ) : null}
      {canReadHealth ? (
        <ButtonLink size="xs" variant="ghost" href={nodeStatusHref(serverId)}>{t("alertRulesPage.incidents.history")}</ButtonLink>
      ) : null}
    </div>
  );
}

function groupIncidents(incidents: AlertIncident[]) {
  const groups = new Map<string, AlertIncident[]>();
  for (const incident of incidents) {
    const key = incident.serverId ? JSON.stringify([incident.serverId, incident.metric]) : incident.id;
    const rows = groups.get(key);
    if (rows) rows.push(incident);
    else groups.set(key, [incident]);
  }
  return Array.from(groups, ([key, rows]) => ({ key, rows }));
}

function ruleOwner(incident: AlertIncident, t: ReturnType<typeof useI18n>["t"]) {
  if (incident.ownedByPlatform) return t("alertRulesPage.incidents.platformRule");
  return incident.ruleTeamName ? t("alertRulesPage.incidents.customerRule", { name: incident.ruleTeamName }) : "";
}

function IncidentRow({ incident, focused, busyAction, ackIncident, resolveIncident, leaveOut }: Pick<Props, "busyAction" | "ackIncident"> & {
  incident: AlertIncident;
  focused: boolean;
  resolveIncident?: (incident: AlertIncident) => void;
  leaveOut?: () => void;
}) {
  const { t, locale } = useI18n();
  const closed = incident.status === "RESOLVED";
  const openedAt = formatDateTime(incident.createdAt, locale);
  const managedByPlatform = incident.canAcknowledge === false;
  const mayAct = !closed && !managedByPlatform;
  return (
    <ListRow
      className={`flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between${focused ? " bg-[var(--accent-bg)] ring-1 ring-inset ring-[var(--accent)]" : ""}`}
    >
      <div
        id={incidentRowId(incident.id)}
        data-incident-focused={focused ? "" : undefined}
        aria-current={focused ? "true" : undefined}
        className="min-w-0 scroll-mt-24"
      >
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={closed ? "neutral" : incident.status === "ACKNOWLEDGED" ? "warning" : "danger"}>
            {t("alertRulesPage.incidents.level", { level: incident.level })}
          </StatusBadge>
          <span className="break-all text-sm font-medium text-[var(--text-primary)]">{ruleOwner(incident, t)}</span>
          <span className="text-xs text-[var(--text-muted)]">
            {closed ? t("alertRulesPage.incidents.focusResolved") : incident.status === "ACKNOWLEDGED"
              ? t("alertRulesPage.incidents.acked")
              : t("alertRulesPage.incidents.open")}
          </span>
          <span className="text-xs text-[var(--text-muted)]">
            {incident.acknowledgedAt
              ? t("alertRulesPage.incidents.openedAndAckedAt", { openedAt, ackedAt: formatDateTime(incident.acknowledgedAt, locale) })
              : t("alertRulesPage.incidents.openedAt", { date: openedAt })}
          </span>
          {incident.acknowledgedBy && (
            <span className="break-all text-xs text-[var(--text-muted)]">
              {t("alertRulesPage.incidents.acknowledgedBy", { name: incident.acknowledgedBy.displayName || incident.acknowledgedBy.username })}
            </span>
          )}
          {managedByPlatform && !closed ? (
            <Badge title={t("alertRulesPage.incidents.managedByPlatformHint")}>
              {t("alertRulesPage.incidents.managedByPlatform")}
            </Badge>
          ) : null}
        </div>
        <p className="mt-1 break-words text-xs text-[var(--text-secondary)]">{incidentDetail(incident, t)}</p>
        {(incident.openingsInDay ?? 0) > 1 || incident.pushesHeld ? (
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            {[
              (incident.openingsInDay ?? 0) > 1 && t("alertRulesPage.incidents.openingsInDay", { count: incident.openingsInDay ?? 0 }),
              incident.pushesHeld && t("alertRulesPage.incidents.pushesHeld"),
            ].filter(Boolean).join(" · ")}
          </p>
        ) : null}
        {!closed && incident.dataStopped ? (
          <p className="mt-1 text-xs text-[var(--warning)]">
            {incident.dataStopped.since
              ? t("alertRulesPage.incidents.noDataSince", { date: formatDateTime(incident.dataStopped.since, locale) })
              : t("alertRulesPage.incidents.noData")}
          </p>
        ) : null}
        {closed && (
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            {[
              incident.resolvedAt && t("alertRulesPage.incidents.focusResolvedAt", { date: formatDateTime(incident.resolvedAt, locale) }),
              incident.closureCause === "manual" && t("alertRulesPage.incidents.manual"),
              incident.closureCause === "sample" && t("alertRulesPage.incidents.recovered"),
            ].filter(Boolean).join(" · ")}
          </p>
        )}
        {incident.remediationJobs?.map(job => (
          <ButtonLink key={job.jobId} href={operationTaskHref(job.jobId)} size="xs" variant="ghost">
            {t("alertRulesPage.incidents.remediation", { name: job.name, status: t(`playbooksPage.status.${job.status}`) })}
          </ButtonLink>
        ))}
        {/* An acknowledged incident has been seen by a person: its unsent channels are no longer waited for. */}
        {incident.status !== "ACKNOWLEDGED" && incident.pendingNotifyChannels?.length ? (
          <p className="mt-1 text-xs text-[var(--warning)]" title={incident.lastNotifyError ?? undefined}>
            {t(incident.nextNotifyAt ? "alertRulesPage.incidents.notifyRetrying" : "alertRulesPage.incidents.notifyFailed", {
              channels: incident.pendingNotifyChannels.join(t("common.listSeparator")),
            })}
          </p>
        ) : null}
      </div>
      {(mayAct && (incident.status === "OPEN" || resolveIncident)) || leaveOut ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {mayAct && incident.status === "OPEN" ? (
            <ActionButton
              size="sm"
              variant="secondary"
              loading={busyAction === `ack:${incident.id}`}
              onClick={() => void ackIncident(incident.id, incident.createdAt)}
            >
              {t("alertRulesPage.incidents.ack")}
            </ActionButton>
          ) : null}
          {mayAct && resolveIncident ? (
            <ActionButton
              size="sm"
              variant="ghost"
              loading={busyAction === `resolve:${incident.id}`}
              onClick={() => resolveIncident(incident)}
            >
              {t("alertRulesPage.incidents.resolve")}
            </ActionButton>
          ) : null}
          {leaveOut ? (
            <RowActionsMenu name={[incidentTitle(incident, t), incident.ruleName].filter(Boolean).join(" · ")}>
              <MenuItem onSelect={leaveOut}>{t("alertRulesPage.incidents.leaveOut", { server: incident.serverName })}</MenuItem>
            </RowActionsMenu>
          ) : null}
        </div>
      ) : null}
    </ListRow>
  );
}
