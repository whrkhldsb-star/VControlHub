"use client";

/**
 * VPS fleet status — Komari / Nezha-inspired probe dashboard.
 *
 * Metrics come from SSH sampling (password/key), not a host agent.
 * Auto-refresh interval is the shared Settings preference only
 * (`vps-preferences.autoRefreshInterval`) — no local toggle.
 */

import { useEffect, useRef } from "react";

import { CapacityForecastPanel } from "./capacity-forecast-panel";
import { FleetResourceSummary } from "./health-dashboard-parts";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { EmptyState, StatCard } from "@/components/page-shell";
import { Notice } from "@/components/ui-primitives";

import { useVpsStatusView } from "./use-vps-status-view";
import { VpsNodeCard } from "./vps-node-card";
import { VpsStatusTable } from "./vps-status-table";
import { VpsStatusToolbar } from "./vps-status-toolbar";

type Props = { serverCount: number; isPlatformAdmin?: boolean; canReadServers?: boolean };

export function VpsStatusClient({ serverCount, isPlatformAdmin = false, canReadServers = true }: Props) {
  const {
    locale,
    t,
    overview,
    history,
    historyErrors,
    loadError,
    lastRefresh,
    isRefreshing,
    refreshIntervalSeconds,
    fetchHealth,
    namedServer,
    expandedServer,
    filter,
    setFilter,
    viewMode,
    setViewModePersist,
    filteredServers,
    toggleExpand,
    loading,
    intervalLabel,
  } = useVpsStatusView();
  const nodes = useRef<HTMLDivElement>(null);
  const arrived = overview !== null;
  useEffect(() => {
    // The server a link names stands first among the nodes: past the page's head and its totals.
    if (arrived && namedServer) nodes.current?.scrollIntoView?.({ block: "start" });
  }, [arrived, namedServer]);

  if (!overview && loadError) {
    return (
      <Notice
        tone="danger"
        action={{
          label: isRefreshing ? t("healthPage.ui.retrying") : t("healthPage.ui.retryLoad"),
          onClick: () => void fetchHealth(),
          disabled: isRefreshing,
        }}
      >
        {loadError}
      </Notice>
    );
  }

  return (
    <div className="flex flex-col gap-4 sm:gap-6">
      {loadError ? (
        <Notice tone="danger">{loadError}</Notice>
      ) : null}

      <section className="grid grid-cols-6 gap-2 max-sm:*:col-span-2 max-sm:*:min-h-0 max-sm:*:p-2 max-sm:[&>:nth-child(-n+2)]:col-span-3 sm:grid-cols-5 sm:gap-3">
        <StatCard label={t("healthPage.summary.total")} value={overview?.total ?? (serverCount > 0 ? serverCount : "—")} />
        <StatCard
          label={t("healthPage.summary.online")}
          value={overview?.servers.filter((s) => s.enabled && s.status === "healthy").length ?? "—"}
          accent
          accentColor="success"
        />
        <StatCard label={t("healthPage.summary.warning")} value={overview?.warning ?? "—"} accent accentColor="warning" />
        <StatCard label={t("healthPage.summary.critical")} value={overview?.critical ?? "—"} accent accentColor="danger" />
        {/* Switched off is a decision, offline an accident: only the second is counted here. */}
        <StatCard label={t("healthPage.status.offline")} value={overview?.servers.filter((s) => s.enabled && s.status === "offline").length ?? "—"} />
      </section>

      <div className="flex flex-col gap-4 sm:gap-6">
        <VpsStatusToolbar
          t={t}
          filter={filter}
          setFilter={setFilter}
          filteredCount={filteredServers.length}
          viewMode={viewMode}
          setViewModePersist={setViewModePersist}
          lastRefresh={lastRefresh}
          refreshIntervalSeconds={refreshIntervalSeconds}
          intervalLabel={intervalLabel}
          fetchHealth={fetchHealth}
          isRefreshing={isRefreshing}
          loading={loading}
          isPlatformAdmin={isPlatformAdmin}
        />

        {loading ? (
          <div className="space-y-4">
            <div
              role="status"
              aria-live="polite"
             data-tile className="px-4 py-3"
            >
              <div className="text-sm font-medium text-[var(--text-primary)]">
                {t("vpsStatusPage.loading.title")}
              </div>
              <div className="mt-1 text-xs text-[var(--text-muted)]">
                {t("vpsStatusPage.loading.description")}
              </div>
            </div>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4" aria-hidden="true">
              {Array.from({ length: Math.min(Math.max(serverCount, 1), 8) }).map((_, i) => (
                <div
                  key={i}
                 data-card className="p-0 h-64 animate-pulse"
                />
              ))}
            </div>
          </div>
        ) : filteredServers.length === 0 && filter === "all" ? (
          // No filter is set: there is no node at all, which is not "no node under the current filter".
          <EmptyState
            variant="boxed"
            text={t("vpsStatusPage.emptyNone")}
            action={canReadServers ? <ButtonLink href="/servers" size="sm" variant="outline">{t("vpsStatusPage.gotoServers")}</ButtonLink> : undefined}
          />
        ) : filteredServers.length === 0 ? (
          <EmptyState
            variant="boxed"
            text={t("vpsStatusPage.empty")}
            action={
              <ActionButton size="sm" variant="secondary" onClick={() => setFilter("all")}>
                {t("vpsStatusPage.filter.all")}
              </ActionButton>
            }
          />
        ) : viewMode === "table" ? (
          <VpsStatusTable servers={filteredServers} locale={locale} t={t} />
        ) : (
          <div ref={nodes} className="grid scroll-mt-20 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
            {filteredServers.map((server) => (
              <VpsNodeCard
                key={server.serverId}
                server={server}
                expanded={expandedServer === server.serverId}
                onToggle={() => void toggleExpand(server.serverId)}
                history={history[server.serverId]}
                historyError={historyErrors[server.serverId]}
                locale={locale}
                t={t}
              />
            ))}
          </div>
        )}

        {overview ? <FleetResourceSummary overview={overview} t={t} /> : null}
      </div>

      {/* Forecasts answer "when will this fill up"; live status comes first. */}
      <CapacityForecastPanel />
    </div>
  );
}
