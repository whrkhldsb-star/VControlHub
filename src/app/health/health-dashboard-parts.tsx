import { StatCard } from "@/components/page-shell";
import type { HealthOverview } from "./health-types";
import { usageBarTone, usageColor, type TFunc } from "./health-dashboard-helpers";
import { ProgressBar } from "@/components/ui-primitives";
import { formatKibPerSecond } from "@/app/vps-status/vps-node-card";

export function SummaryCard({
	label,
	value,
	color,
}: {
	label: string;
	value: number | string;
	color: string;
}) {
	const accentColor = color === "emerald" || color === "amber" || color === "rose" ? color : undefined;
	return <StatCard label={label} value={value} accent={Boolean(accentColor)} accentColor={accentColor} />;
}

function FleetMetricBar({ label, value, unit }: { label: string; value: number | undefined; unit: string }) {
	return (
		<div data-tile className="p-3">
			<div className="flex items-baseline justify-between">
				<p className="text-xs text-[var(--text-muted)]">{label}</p>
				<p className={`text-xl font-bold ${usageColor(value)}`}>
					{value === undefined ? "—" : `${value}${unit}`}
				</p>
			</div>
			{value !== undefined && <ProgressBar label={label} value={value} height="sm" tone={usageBarTone(value)} className="mt-2" />}
		</div>
	);
}

export function FleetResourceSummary({
	overview,
	t,
}: {
	overview: HealthOverview;
	t: TFunc;
}) {
	const onlineServers = overview.servers.filter(s => s.status !== "offline");
	if (!onlineServers.length) return null;

	const readings = (metric: "cpu" | "mem" | "diskMax" | "loadAvg1m" | "networkInKbps" | "networkOutKbps") =>
		onlineServers.map(s => s[metric]).filter((n): n is number => n !== undefined && Number.isFinite(n));
	const sum = (values: number[]) => values.reduce((total, n) => total + n, 0);
	const avg = (values: number[], scale = 1) => values.length ? Math.round(sum(values) * scale / values.length) / scale : undefined;
	const avgCpu = avg(readings("cpu"));
	const avgMem = avg(readings("mem"));
	const avgDisk = avg(readings("diskMax"));
	const avgLoad = avg(readings("loadAvg1m"), 100);

	const top5 = onlineServers.filter(s => s.cpu !== undefined || s.mem !== undefined || s.diskMax !== undefined)
		.sort(
			(a, b) =>
				(b.cpu ?? 0) +
				(b.mem ?? 0) +
				(b.diskMax ?? 0) -
				((a.cpu ?? 0) + (a.mem ?? 0) + (a.diskMax ?? 0)),
		)
		.slice(0, 5);

	const incoming = readings("networkInKbps");
	const outgoing = readings("networkOutKbps");

	return (
		<section data-card className="space-y-3 p-4 sm:order-first">
			<div className="flex items-center justify-between">
				<div>
					<p className="text-xs text-[var(--text-muted)]">
						{t("healthPage.fleet.eyebrow")}
					</p>
					<h2 className="ui-title-section mt-1">
						{t("healthPage.fleet.title")}
					</h2>
				</div>
				<span className="text-xs text-[var(--text-muted)]">
					{t("healthPage.fleet.basedOn", { count: onlineServers.length })}
				</span>
			</div>
			<div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
				<FleetMetricBar label={t("healthPage.fleet.avgCpu")} value={avgCpu} unit="%" />
				<FleetMetricBar label={t("healthPage.fleet.avgMem")} value={avgMem} unit="%" />
				<FleetMetricBar label={t("healthPage.fleet.avgDisk")} value={avgDisk} unit="%" />
				<div data-tile className="p-3">
					<p className="text-xs text-[var(--text-muted)]">
						{t("healthPage.fleet.avgLoad")}
					</p>
					<p className="mt-1 text-xl font-bold text-[var(--text-primary)]">{avgLoad ?? "—"}</p>
				</div>
			</div>
			<div className="flex flex-wrap gap-4 text-xs text-[var(--text-secondary)]">
				<span>
					{t("healthPage.fleet.netIn")}{t("common.colon")}
					<strong className="text-[var(--text-primary)]">{formatKibPerSecond(incoming.length ? sum(incoming) : undefined)}</strong>
				</span>
				<span>
					{t("healthPage.fleet.netOut")}{t("common.colon")}
					<strong className="text-[var(--text-primary)]">{formatKibPerSecond(outgoing.length ? sum(outgoing) : undefined)}</strong>
				</span>
			</div>
			{top5.length > 0 && (
				<div className="space-y-1.5">
					<p className="text-xs text-[var(--text-muted)]">
						{t("healthPage.fleet.top5")}
					</p>
					{top5.map((s, i) => {
						return (
							<div key={s.serverId} className="flex items-center gap-2 text-xs">
								<span className="w-4 text-[var(--text-muted)]">{i + 1}.</span>
								<span className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]">
									{s.serverName}
								</span>
								<span className={usageColor(s.cpu)}>CPU {s.cpu ?? "-"}%</span>
								<span className={usageColor(s.mem)}>{t("healthPage.ui.memory")} {s.mem ?? "-"}%</span>
								<span className={usageColor(s.diskMax)}>{t("healthPage.ui.disk")} {s.diskMax ?? "-"}%</span>
							</div>
						);
					})}
				</div>
			)}
		</section>
	);
}
