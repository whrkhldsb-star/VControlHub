/**
 * Table view of the VPS fleet. Extracted 1:1 from `vps-status-client.tsx`.
 */

import { formatBytes } from "@/lib/format/bytes";
import { ArrowDown, ArrowUp } from "@/components/icons";
import { nodeErrorText } from "./node-error";
import { isUnmanageable } from "@/lib/monitoring/manageability";
import { NodeSampleTiming } from "./node-sample-timing";

import {
	healthStatusBadgeTone,
	statusLabelKey,
	statusToneClasses,
	unknownTone,
	usageColor,
} from "@/app/health/health-dashboard-helpers";
import type { ServerHealth } from "@/app/health/health-types";

import { StatusBadge } from "@/components/status-badge";
import { formatShortDate, formatShortTime } from "@/lib/datetime/format";
import type { Locale } from "@/lib/i18n/core";
import { formatDisk, formatKibPerSecond, formatMem, uptimeText } from "./vps-node-card";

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
		<div data-card className="relative p-0 overflow-x-auto">
			<table className="min-w-full border-collapse text-left text-xs">
				<thead className="bg-[var(--surface-elevated)] text-xs text-[var(--text-muted)]">
					<tr>
						<th className="px-3 py-2.5 font-medium">{t("vpsStatusPage.table.name")}</th>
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
								className="border-t border-[var(--border-subtle)] hover:bg-[var(--surface-elevated)]/60"
							>
								<td className="px-3 py-2.5">
									<div className="flex items-center gap-2">
										<span className={`inline-flex h-2 w-2 rounded-full ${sc.dot}`} />
										<div className="min-w-0">
											<div className="truncate font-medium text-[var(--text-primary)]">
												{server.serverName}
											</div>
											<div className="truncate font-mono text-xs text-[var(--text-muted)]">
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
								</td>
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
									<span className="inline-flex items-center gap-2">
										<span className="inline-flex items-center gap-0.5" title={t("vpsStatusPage.metric.netIn")}><ArrowDown size={12} aria-hidden /><span className="sr-only">{t("vpsStatusPage.metric.netIn")}</span>{formatBytes(server.monthlyRxBytes)}</span>
										<span className="inline-flex items-center gap-0.5" title={t("vpsStatusPage.metric.netOut")}><ArrowUp size={12} aria-hidden /><span className="sr-only">{t("vpsStatusPage.metric.netOut")}</span>{formatBytes(server.monthlyTxBytes)}</span>
									</span>
									{server.monthlyTrafficSince ? (
										<span className="block text-xs text-[var(--text-muted)]">
											{t("vpsStatusPage.metric.monthTrafficSince", { time: `${formatShortDate(server.monthlyTrafficSince, locale)} ${formatShortTime(server.monthlyTrafficSince, locale)}` })}
										</span>
									) : null}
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
		</div>
	);
}
