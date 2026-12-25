"use client";

import { ButtonLink } from "@/components/action-button";
import { Activity, ArrowDown, ArrowUp } from "@/components/icons";
import { EmptyState, ListPanel, MetricPanel } from "@/components/page-shell";
import { StatusBadge } from "@/components/status-badge";
import { InlineLoading, Notice, ProgressBar } from "@/components/ui-primitives";
import { formatDateTime, formatShortDate } from "@/lib/datetime/format";
import { formatBytes, formatBytesPerSecond } from "@/lib/format/bytes";
import { useI18n } from "@/lib/i18n/use-locale";
import type { CounterDto } from "@/lib/monitoring/counters";
import type { ServerTraffic } from "@/lib/monitoring/server-traffic";
import { formatNotificationTimeAgo } from "@/lib/notification/time-ago";
import { isTrafficQuotaMode, quotaCountedBytes, quotaUsagePercent } from "@/lib/public-status/billing";
import type { Tone } from "@/lib/ui/classes";

export type ServerTrafficData = { servers: ServerTraffic[]; truncated: boolean; receivedAt: number };

const STATE_BADGES: Partial<Record<ServerTraffic["state"], { tone: Tone; label: string }>> = {
  offline: { tone: "danger", label: "trafficPage.state.offline" },
  stale: { tone: "warning", label: "trafficPage.state.stale" },
  unknown: { tone: "neutral", label: "trafficPage.state.unknown" },
};

/** Name, two rates, the month and the time of the sample side by side from a laptop on; a phone has the time beside the name. */
const COLUMNS = "lg:grid-cols-[minmax(0,1.3fr)_7.5rem_7.5rem_minmax(0,1.5fr)_7.5rem]";

const sum = (values: ReadonlyArray<CounterDto | null>): bigint => values.reduce<bigint>((total, value) => total + BigInt(value ?? 0), BigInt(0));
const rate = (value: number | null) => (value === null ? "—" : formatBytesPerSecond(Math.round(value)));

/** The busiest of the month first: the order stays put from one refresh to the next, as an order by current rate would not. */
function byMonthTotal(a: ServerTraffic, b: ServerTraffic): number {
  const difference = sum([b.monthRxBytes, b.monthTxBytes]) - sum([a.monthRxBytes, a.monthTxBytes]);
  return difference === BigInt(0) ? 0 : difference > BigInt(0) ? 1 : -1;
}

function Flow({ direction, label, children }: { direction: "down" | "up"; label: string; children: string }) {
  const Icon = direction === "down" ? ArrowDown : ArrowUp;
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap tabular-nums">
      <Icon size={12} aria-hidden className={direction === "down" ? "text-[var(--accent)]" : "text-[var(--success)]"} />
      <span className="sr-only">{label}</span>
      {children}
    </span>
  );
}

function MonthTraffic({ server }: { server: ServerTraffic }) {
  const { t, locale } = useI18n();
  const mode = isTrafficQuotaMode(server.quotaMode) ? server.quotaMode : "sum";
  const used = quotaCountedBytes(mode, server.monthRxBytes, server.monthTxBytes);
  const percent = quotaUsagePercent(mode, server.monthRxBytes, server.monthTxBytes, server.quotaBytes);
  return (
    <div className="col-span-2 min-w-0 space-y-1.5 lg:col-span-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[var(--text-secondary)]">
        <span className="text-[var(--text-muted)] lg:sr-only">{t("trafficPage.th.month")}</span>
        <Flow direction="down" label={t("trafficPage.rxShort")}>{formatBytes(server.monthRxBytes)}</Flow>
        <Flow direction="up" label={t("trafficPage.txShort")}>{formatBytes(server.monthTxBytes)}</Flow>
        {server.monthSince ? <span className="text-[var(--text-muted)]">{t("trafficPage.monthSince", { date: formatShortDate(server.monthSince, locale) })}</span> : null}
      </div>
      {percent !== null ? (
        <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
          <ProgressBar
            value={percent}
            height="sm"
            tone={percent >= 90 ? "danger" : percent >= 75 ? "warning" : "accent"}
            label={t("trafficPage.quotaLabel", { server: server.serverName })}
            className="max-w-40 flex-1"
          />
          <span className="whitespace-nowrap tabular-nums">{t("trafficPage.quota", { percent: Math.round(percent), used: formatBytes(used), limit: formatBytes(server.quotaBytes) })}</span>
        </div>
      ) : null}
    </div>
  );
}

function ServerRow({ server, receivedAt }: { server: ServerTraffic; receivedAt: number }) {
  const { t, locale } = useI18n();
  const badge = STATE_BADGES[server.state];
  return (
    <li className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 px-4 py-3.5 sm:px-5 lg:items-center ${COLUMNS}`} data-server-traffic={server.serverId}>
      <div className="min-w-0">
        <div className="truncate text-sm font-medium text-[var(--text-primary)]" title={server.serverName}>{server.serverName}</div>
        <div className="truncate font-mono text-xs text-[var(--text-muted)]">{[server.host, server.iface].filter(Boolean).join(" · ")}</div>
      </div>
      <div className="space-y-1 whitespace-nowrap text-right text-xs text-[var(--text-muted)] lg:order-last" title={server.sampledAt ? formatDateTime(server.sampledAt, locale) : undefined}>
        {badge ? <div><StatusBadge tone={badge.tone} size="sm">{t(badge.label)}</StatusBadge></div> : null}
        <div>{server.sampledAt ? t("trafficPage.sampled", { ago: formatNotificationTimeAgo(server.sampledAt, receivedAt, t, locale) }) : t("trafficPage.neverSampled")}</div>
      </div>
      <div className="col-span-2 flex gap-x-8 text-sm font-semibold text-[var(--text-primary)] lg:contents">
        <Flow direction="down" label={t("trafficPage.rxShort")}>{rate(server.rxRate)}</Flow>
        <Flow direction="up" label={t("trafficPage.txShort")}>{rate(server.txRate)}</Flow>
      </div>
      <MonthTraffic server={server} />
    </li>
  );
}

/** What every server moves now and has moved this month, from the samples the hub takes in the background anyway. */
export function ServerTrafficSection({ data, loading, error }: { data: ServerTrafficData | null; loading: boolean; error: string }) {
  const { t } = useI18n();
  if (!data) {
    return error ? <Notice tone="danger">{error}</Notice> : loading ? <InlineLoading label={t("trafficPage.loading")} /> : null;
  }
  const servers = [...data.servers].sort(byMonthTotal);
  const known = servers.filter((server) => server.rxRate !== null);
  const month = servers.filter((server) => server.monthRxBytes !== null);
  return (
    <>
      {error ? <Notice tone="danger">{error}</Notice> : null}
      {data.truncated ? <Notice tone="warning">{t("trafficPage.truncated", { count: servers.length })}</Notice> : null}
      {servers.length > 1 ? (
        <MetricPanel
          title={t("trafficPage.card.total")}
          metrics={[
            { label: t("trafficPage.total.rxNow"), value: known.length ? formatBytesPerSecond(known.reduce((total, server) => total + Math.round(server.rxRate ?? 0), 0)) : "—" },
            { label: t("trafficPage.total.txNow"), value: known.length ? formatBytesPerSecond(known.reduce((total, server) => total + Math.round(server.txRate ?? 0), 0)) : "—" },
            { label: t("trafficPage.total.rxMonth"), value: month.length ? formatBytes(sum(month.map((server) => server.monthRxBytes))) : "—" },
            { label: t("trafficPage.total.txMonth"), value: month.length ? formatBytes(sum(month.map((server) => server.monthTxBytes))) : "—" },
          ]}
        />
      ) : null}
      <ListPanel
        title={t("trafficPage.card.remote")}
        count={servers.length || undefined}
        description={t("trafficPage.remoteDesc")}
        empty={servers.length === 0 ? (
          <EmptyState
            icon={<Activity size={20} />}
            text={t("trafficPage.noRemote")}
            action={<ButtonLink href="/servers" size="sm" variant="secondary">{t("trafficPage.gotoServers")}</ButtonLink>}
          />
        ) : undefined}
      >
        <div aria-hidden className={`hidden gap-x-4 px-5 py-2 text-xs text-[var(--text-muted)] lg:grid ${COLUMNS}`}>
          <span>{t("trafficPage.th.server")}</span>
          <span>{t("trafficPage.th.rxRate")}</span>
          <span>{t("trafficPage.th.txRate")}</span>
          <span>{t("trafficPage.th.month")}</span>
          <span className="text-right">{t("trafficPage.th.sampled")}</span>
        </div>
        <ul className="divide-y divide-[var(--border-subtle)]">
          {servers.map((server) => <ServerRow key={server.serverId} server={server} receivedAt={data.receivedAt} />)}
        </ul>
      </ListPanel>
    </>
  );
}
