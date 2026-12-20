import type { TFunc } from "@/app/health/health-dashboard-helpers";
import type { ServerHealth } from "@/app/health/health-types";
import { APP_TIME_ZONE, formatDateTime } from "@/lib/datetime/format";
import type { Locale } from "@/lib/i18n/core";

export function NodeSampleTiming({ server, locale, t }: { server: ServerHealth; locale: Locale; t: TFunc }) {
	const failure = server.enabled && (server.status === "offline" || server.error);
	const interval = server.samplingIntervalSeconds;

	return (
		<div className="space-y-1 text-xs text-[var(--text-secondary)]">
			<p>{server.lastSampleAt
				? t("vpsStatusPage.sample.last", { time: formatDateTime(server.lastSampleAt, locale) })
				: server.metricsUnavailable ? t("vpsStatusPage.sample.unavailable") : t("vpsStatusPage.sample.never")}</p>
			{failure && (
				<p className="text-[var(--danger)]">
					{server.failedSince
						? t("vpsStatusPage.sample.failedSince", { time: formatDateTime(server.failedSince, locale) })
						: t("vpsStatusPage.sample.failedAt", { time: formatDateTime(server.lastCheck, locale) })}
				</p>
			)}
			<p className="text-[var(--text-muted)]">
				{APP_TIME_ZONE}
				{interval ? ` · ${t("vpsStatusPage.sample.interval", { seconds: interval })}` : null}
			</p>
		</div>
	);
}
