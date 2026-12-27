"use client";

import Link from "next/link";

import { useState } from "react";

import { formatTime } from "@/lib/datetime/format";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";

import { ActiveIncidentsBanner } from "./active-incidents-banner";
import { healthStatusBadgeTone, statusLabelKey } from "@/components/health/health-status";
import { repairSuggestions } from "./health-dashboard-helpers";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import type { SystemHealthCheck, SystemHealthReport } from "@/lib/system-health/service";
import { Badge, Notice } from "@/components/ui-primitives";
import { Toolbar, StatCard, StatGrid } from "@/components/page-shell";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { ChevronRight, RefreshCw } from "@/components/icons";

function isSystemHealthReport(value: unknown): value is SystemHealthReport {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { generatedAt?: unknown; summary?: unknown; checks?: unknown };
  return typeof candidate.generatedAt === "string" && typeof candidate.summary === "object" && Array.isArray(candidate.checks);
}

const SEVERITY: Record<string, number> = { critical: 0, warning: 1 };

/** The checks that found a problem first, worst first; each group keeps the server's order. */
export function checksByUrgency<T extends { status: string }>(checks: readonly T[]): T[] {
  return [...checks].sort((a, b) => (SEVERITY[a.status] ?? 2) - (SEVERITY[b.status] ?? 2));
}

function checkMessage(check: SystemHealthCheck, t: ReturnType<typeof useI18n>["t"]) {
  if (check.id === "notification-settings" && typeof check.params?.channels === "string") {
    const channels = [t("alertRulesPage.channel.in_app"), ...check.params.channels.split(",").map(id => t(`alertRulesPage.channel.${id}`))];
    return t("healthPage.enabledChannels", { channels: channels.join(t("common.listSeparator")) });
  }
  return t(`healthPage.check.${check.id}.message.${check.messageCode ?? check.status}`, check.params);
}

export function SystemHealthClient() {
  const { locale, t } = useI18n();
  const [lastRefresh, setLastRefresh] = useState("");
  // The self-check is a snapshot: read once, and again on request. The checks are worded in the page's language.
  const report = useApiResource<SystemHealthReport>({
    key: locale,
    fetcher: async (signal) => {
      const body = await api.get("/api/system-health", { signal });
      // An unexpected payload must not leave the page looking healthy: it fails like an unanswered request.
      if (!isSystemHealthReport(body)) throw new Error(t("healthPage.error.loadStatus"));
      return body;
    },
    keepPreviousData: true,
    errorFallback: t("healthPage.error.loadStatus"),
    onSuccess: () => setLastRefresh(formatTime(new Date(), locale)),
  });
  const { data: systemHealth, error: loadError, loading: isRefreshing, reload: fetchSystemHealth } = report;
  const advice = repairSuggestions(systemHealth, t);

  const loading = systemHealth === null && !loadError;

  return (
    <div className="space-y-6">
      <ActiveIncidentsBanner />

      {loadError ? <Notice tone="danger" action={{ label: t("healthPage.ui.retryLoad"), onClick: () => void fetchSystemHealth() }}>{loadError}</Notice> : null}

      <Toolbar className="justify-between">
        <div className="text-xs text-[var(--text-muted)]">
          {t("healthPage.ui.lastRefresh")}{t("common.colon")}{lastRefresh || "—"}
          {systemHealth
            ? systemHealth.summary.critical > 0
              ? ` · ${t("healthPage.ui.overallCritical")}`
              : systemHealth.summary.warning > 0
                ? ` · ${t("healthPage.ui.overallWarning")}`
                : ` · ${t("healthPage.ui.overallHealthy")}`
            : ""}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <ActionButton variant="secondary" onClick={() => void fetchSystemHealth()} disabled={isRefreshing}>
            <RefreshCw size={16} aria-hidden className={isRefreshing ? "animate-spin" : undefined} />
            {t("common.refresh")}
          </ActionButton>
          <ButtonLink variant="outline" href="/alert-rules#incidents">
            {t("healthPage.openIncidents")}
          </ButtonLink>
          <ButtonLink variant="outline" iconRight={<ChevronRight aria-hidden />}
            href="/vps-status">
            {t("healthPage.ui.gotoVpsStatus")}
          </ButtonLink>
        </div>
      </Toolbar>

      {systemHealth ? <StatGrid cols={3}>
        <StatCard label={t("healthPage.status.healthy")} value={systemHealth.summary.healthy} accent accentColor="success" />
        <StatCard label={t("healthPage.status.warning")} value={systemHealth.summary.warning} accent={systemHealth.summary.warning > 0} accentColor="warning" />
        <StatCard label={t("healthPage.status.critical")} value={systemHealth.summary.critical} accent={systemHealth.summary.critical > 0} accentColor="danger" />
      </StatGrid> : null}

      {loading ? (
        <section
         data-card className="space-y-3 p-4"
          aria-busy="true"
          aria-label={t("healthPage.ui.selfCheck")}
        >
          <p className="text-xs text-[var(--text-muted)]">
            {t("healthPage.ui.selfCheck")}
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
               data-card className="h-24 animate-pulse p-4"
              />
            ))}
          </div>
        </section>
      ) : null}

      {systemHealth ? (
        <section className="space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="text-xs text-[var(--text-muted)]">
                {t("healthPage.ui.selfCheck")}
              </p>
              <h2 className="ui-title-section mt-1">
                {t("healthPage.ui.repairSuggestions")}
              </h2>
              <p className="mt-1 text-xs text-[var(--text-secondary)]">
                {t("healthPage.ui.checksSummary", systemHealth.summary)}
              </p>
            </div>
            <ButtonLink variant="ghost" size="sm" href="/audit">
              {t("healthPage.ui.auditLog")}
            </ButtonLink>
          </div>
          {advice.length === 0 ? (
            <Notice tone="success">{t("healthPage.repair.allHealthy")}</Notice>
          ) : null}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {advice.map((item) => {
              return (
                <article key={item.id} data-card>
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="ui-title-group">
                      {item.label}
                    </h3>
                    <Badge tone={healthStatusBadgeTone(item.status)}>
                      {getDomainStatusLabel(t, item.status)}
                    </Badge>
                  </div>
                  <p className="mt-2 text-sm leading-6 text-[var(--text-secondary)]">
                    {item.description}
                  </p>
                  <p className="mt-3 text-xs text-[var(--text-secondary)]">
                    {t("healthPage.ui.suggestedAction")}
                    {item.href ? (
                      <Link
                        href={item.href}
                        className="text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                      >
                        {item.action}
                      </Link>
                    ) : (
                      item.action
                    )}
                  </p>
                </article>
              );
            })}
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            {/* A warning used to sit wherever its check comes in the list, often under ten passing ones. */}
            {checksByUrgency(systemHealth.checks).map((check) => {
              return (
                <div key={check.id} data-inset data-health-check={check.id} data-status={check.status} className="p-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="text-sm font-medium text-[var(--text-primary)]">
                      {t(`healthPage.check.${check.id}.label`, check.params)}
                    </div>
                    <Badge tone={healthStatusBadgeTone(check.status)}>
                      {t(statusLabelKey(check.status))}
                    </Badge>
                  </div>
                  <p className="mt-1 text-xs text-[var(--text-secondary)]">
                    {checkMessage(check, t)}
                  </p>
                  {check.detail ? (
                    <p className="mt-1 break-all whitespace-pre-line text-xs text-[var(--text-muted)]">
                      {check.detail}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}
