/**
 * SparklineChart — small inline SVG trend chart used by the health dashboard's
 * per-server trend expansion panel.
 *
 * The component is pure (no hooks/state/context): it only transforms
 * `MetricPoint[]` into SVG paths, so it remains safe to lazy-load.
 */
import { formatShortTime } from "@/lib/datetime/format";
import { browserT as t } from "@/lib/i18n/browser-translations";
import type { MetricPoint } from "./health-types";

export type SparklineChartProps = {
	data: MetricPoint[];
	locale: "zh" | "en";
};

function buildPath(
	data: MetricPoint[],
	select: (point: MetricPoint) => number | null,
	toX: (timestamp: number) => number,
	toY: (value: number) => number,
) {
	const segments = [];
	let command = "M";
	for (const point of data) {
		const value = select(point);
		if (!point.online || value == null || !Number.isFinite(value)) {
			command = "M";
			continue;
		}
		segments.push(`${command} ${toX(new Date(point.t).getTime())} ${toY(value)}`);
		command = "L";
	}
	return segments.join(" ");
}

export function SparklineChart({ data, locale }: SparklineChartProps) {
	if (data.length === 0) {
		return <div className="text-xs text-[var(--text-muted)]">{t("healthPage.sparkline.noHistoryData", locale)}</div>;
	}

	const labels = {
		cpu: t("healthPage.ui.cpu", locale),
		memory: t("healthPage.ui.memory", locale),
		disk: t("healthPage.ui.disk", locale),
	};
	const width = 700;
	const height = 200;
	const padX = 40;
	const padY = 20;
	const plotWidth = width - padX * 2;
	const plotHeight = height - padY * 2;
	const maxValue = 100;
	const minTime = new Date(data[0]!.t).getTime();
	const maxTime = new Date(data[data.length - 1]!.t).getTime();
	const timeRange = maxTime - minTime || 1;
	const toX = (timestamp: number) => padX + ((timestamp - minTime) / timeRange) * plotWidth;
	const toY = (value: number) => padY + plotHeight - (value / maxValue) * plotHeight;

	const cpuPath = buildPath(data, (point) => point.cpu, toX, toY);
	const memPath = buildPath(data, (point) => point.mem, toX, toY);
	const diskPath = buildPath(data, (point) => point.disk, toX, toY);
	const warnY = toY(80);
	const critY = toY(95);

	return (
		<div className="overflow-x-auto">
			<svg viewBox={`0 0 ${width} ${height}`} className="w-full min-w-[500px]" style={{ height: "auto" }}>
				<line x1={padX} y1={warnY} x2={width - padX} y2={warnY} stroke="var(--warning)" strokeWidth={1} strokeDasharray="4,4" opacity={0.4} />
				<line x1={padX} y1={critY} x2={width - padX} y2={critY} stroke="var(--danger)" strokeWidth={1} strokeDasharray="4,4" opacity={0.4} />
				<text x={padX - 4} y={warnY + 4} textAnchor="end" fill="var(--warning)" opacity={0.7} fontSize={9}>80%</text>
				<text x={padX - 4} y={critY + 4} textAnchor="end" fill="var(--danger)" opacity={0.7} fontSize={9}>95%</text>

				<path d={cpuPath} fill="none" stroke="var(--success)" strokeWidth={1.5} />
				<path d={memPath} fill="none" stroke="var(--accent)" strokeWidth={1.5} />
				<path d={diskPath} fill="none" stroke="var(--purple)" strokeWidth={1.5} />

				{data.filter((_, index) => index % Math.ceil(data.length / 6) === 0).map((point) => {
					const x = toX(new Date(point.t).getTime());
					return (
						<text key={point.t} x={x} y={height - 4} textAnchor="middle" fill="var(--text-muted)" opacity={0.7} fontSize={9}>
							{formatShortTime(point.t, locale)}
						</text>
					);
				})}
			</svg>
			<div className="mt-2 flex gap-4 text-xs text-[var(--text-muted)]">
				<span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[var(--success)]" />{labels.cpu}</span>
				<span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[var(--accent)]" />{labels.memory}</span>
				<span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[var(--purple)]" />{labels.disk}</span>
			</div>
		</div>
	);
}
