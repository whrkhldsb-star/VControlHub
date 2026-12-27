/**
 * Table view of the VPS fleet.
 */

import { nodeErrorText } from "./node-error";
import { isUnmanageable } from "@/lib/monitoring/manageability";
import { NodeSampleTiming } from "./node-sample-timing";

import { healthStatusBadgeTone, statusLabelKey, statusToneClasses, unknownTone } from "@/components/health/health-status";
import { ServerNameHeader, ServerTableRegion } from "@/components/health/server-table";
import { usageColor } from "./usage-tone";
import type { ServerHealth } from "./fleet-types";

import { StatusBadge } from "@/components/status-badge";
import type { Locale } from "@/lib/i18n/core";
import { formatDisk, formatKibPerSecond, formatMem, MonthTraffic, uptimeText } from "./vps-node-card";

export function VpsStatusTable({
  servers,
  locale,
  t,
}: {
  servers: ServerHealth[];
  locale: Locale;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  return (
    <ServerTableRegion label={t("vpsStatusPage.title")}>
      <table className="min-w-full border-separate border-spacing-0 text-left text-xs">
        <caption className="sr-only">{t("vpsStatusPage.title")}</caption>
        <thead className="bg-[var(--surface-elevated)] text-xs text-[var(--text-muted)]">
          <tr>
            <ServerNameHeader scope="col">{t("vpsStatusPage.table.name")}</ServerNameHeader>
            <th className="px-3 py-2.5 font-medium">{t("vpsStatusPage.table.status")}</th>
            <th className="px-3 py-2.5 font-medium">{t("vpsStatusPage.table.cpu")}</th>
            <th className="px-3 py-2.5 font-medium">{t("vpsStatusPage.table.mem")}</th>
            <th className="px-3 py-2.5 font-medium">{t("vpsStatusPage.table.disk")}</th>
            <th className="px-3 py-2.5 font-medium">{t("vpsStatusPage.table.load")}</th>
            <th className="px-3 py-2.5 font-medium">{t("vpsStatusPage.table.net")}</th>
            <th className="px-3 py-2.5 font-medium">{t("vpsStatusPage.table.monthTraffic")}</th>
            <th className="px-3 py-2.5 font-medium">{t("vpsStatusPage.table.uptime")}</th>
            <th className="px-3 py-2.5 font-medium">{t("vpsStatusPage.table.updated")}</th>
          </tr>
        </thead>
        <tbody>
          {servers.map((server) => {
            const sc = statusToneClasses[server.status] ?? unknownTone;
            return (
              <tr
                key={server.serverId}
                className="group/row hover:bg-[var(--surface-hover)]"
              >
                <ServerNameHeader scope="row">
                  <div className="flex items-center gap-2">
                    <span className={`inline-flex h-2 w-2 shrink-0 rounded-full ${sc.dot}`} />
                    <div className="min-w-0 font-normal">
                      <div className="truncate font-medium text-[var(--text-primary)]" title={server.serverName}>
                        {server.serverName}
                      </div>
                      <div className="truncate font-mono text-xs text-[var(--text-muted)]" title={server.host}>
                        {server.host}
                      </div>
                      {/* Why it could not be sampled: the card says so, and the table said "offline" alone. */}
                      {server.error ? (
                        <div className="max-w-xs truncate text-xs text-[var(--danger)]" title={nodeErrorText(server, t) ?? undefined}>
                          {nodeErrorText(server, t)}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </ServerNameHeader>
                <td className="px-3 py-2.5">
                  <StatusBadge tone={server.enabled ? healthStatusBadgeTone(server.status) : "neutral"} size="sm">
                    {t(!server.enabled ? "vpsStatusPage.disabled" : isUnmanageable(server) ? "vpsStatusPage.unmanageable" : statusLabelKey(server.status))}
                  </StatusBadge>
                </td>
                <td className={`px-3 py-2.5 font-mono tabular-nums ${usageColor(server.cpu)}`}>
                  {server.cpu !== undefined ? `${server.cpu.toFixed(1)}%` : "—"}
                </td>
                <td className={`px-3 py-2.5 font-mono tabular-nums ${usageColor(server.mem)}`}>
                  {server.mem !== undefined ? `${server.mem.toFixed(1)}%` : "—"}
                  {server.memUsedMb !== undefined ? (
                    <div className="text-xs font-normal text-[var(--text-muted)]">
                      {formatMem(server.memUsedMb, server.memTotalMb)}
                    </div>
                  ) : null}
                </td>
                <td className={`px-3 py-2.5 font-mono tabular-nums ${usageColor(server.diskMax)}`}>
                  {server.diskMax !== undefined ? `${server.diskMax.toFixed(1)}%` : "—"}
                  {server.diskUsedLabel ? (
                    <div className="text-xs font-normal text-[var(--text-muted)]">
                      {formatDisk(server.diskUsedLabel, server.diskTotalLabel)}
                    </div>
                  ) : null}
                </td>
                <td className="px-3 py-2.5 font-mono tabular-nums text-[var(--text-secondary)]">
                  {server.loadAvg1m !== undefined ? server.loadAvg1m.toFixed(2) : "—"}
                </td>
                <td className="px-3 py-2.5 font-mono tabular-nums text-[var(--text-secondary)]">
                  {formatKibPerSecond(server.networkInKbps)} / {formatKibPerSecond(server.networkOutKbps)}
                </td>
                <td className="px-3 py-2.5 font-mono tabular-nums text-[var(--text-secondary)]">
                  <MonthTraffic server={server} locale={locale} t={t} />
                </td>
                <td className="px-3 py-2.5 text-[var(--text-secondary)]">{uptimeText(server, locale)}</td>
                <td className="whitespace-nowrap px-3 py-2.5">
                  <NodeSampleTiming server={server} locale={locale} t={t} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </ServerTableRegion>
  );
}
