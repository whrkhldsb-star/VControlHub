import type { TFn } from "@/lib/i18n/core";
import type { ServerHealth } from "./fleet-types";
import { APP_TIME_ZONE, formatDateTime } from "@/lib/datetime/format";
import type { Locale } from "@/lib/i18n/core";

/** When the node was last sampled, and since when that has failed. The zone and the cadence, the same for every node, are in the hint. */
export function NodeSampleTiming({ server, locale, t }: { server: ServerHealth; locale: Locale; t: TFn }) {
  const failure = server.enabled && (server.status === "offline" || server.error);
  const interval = server.samplingIntervalSeconds;

  return (
    <div className="space-y-1 text-xs text-[var(--text-muted)]" title={[APP_TIME_ZONE, interval ? t("vpsStatusPage.sample.interval", { seconds: interval }) : null].filter(Boolean).join(" · ")}>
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
    </div>
  );
}
