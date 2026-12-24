import { labelOr } from "@/lib/i18n/core";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { dayCoverageMinutes } from "@/lib/uptime/coverage";
import { appTimeZoneDateKey, shiftAppTimeZoneDay } from "@/lib/datetime/time-zone";
import { formatDateTime } from "@/lib/datetime/format";
import { getPublicStatus } from "@/lib/public-status/platform";
import { createLogger } from "@/lib/logging";
import { getAllUptimeDataInternal, type UptimeDay } from "@/lib/uptime/internal";
import type { SessionPayload } from "@/lib/auth/session";
import { canReadInternalStatus } from "@/lib/uptime/access";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { currentCustomerLabel } from "@/lib/team/service";
import { Badge } from "@/components/ui-primitives";
import type { SystemHealthCheck } from "@/lib/system-health/service";
import {
  calculateWeightedSla,
  calculateWindowCoverage,
  describeUptimeDay,
  getUptimeColorClass,
} from "./uptime-presentation";

const logger = createLogger("status:page");

type Locale = Parameters<typeof t>[1];

export function healthLabel(status: string, locale: Locale) {
  switch (status) {
    case "healthy":
      return t("statusPage.health.healthy", locale);
    case "warning":
      return t("statusPage.health.warning", locale);
    case "degraded":
      return t("statusPage.health.degraded", locale);
    case "critical":
      return t("statusPage.health.critical", locale);
    default:
      return status;
  }
}

export function healthDotClass(status: string) {
  return status === "healthy" ? "bg-[var(--success)]" : status === "warning" ? "bg-[var(--warning)]" : "bg-[var(--danger)]";
}

/** The translated text, or the service's own wording when no entry exists. */
const translatedOr = (key: string, fallback: string, locale: Locale, vars?: Record<string, string | number>) => labelOr((name, values) => t(name, locale, values), key, fallback, vars);

/** `customer` names whose servers these are: the selected customer, or every customer for an administrator who picked none. */
function UptimeHeatmaps({ servers, customer, locale }: { servers: Array<{ id: string; name?: string | null; data?: UptimeDay[] }>; customer: string; locale: Locale }) {
  return (
    <div className="mt-8">
      <h2 className="ui-title-section">{t("statusPage.uptime.title", locale, { customer, count: servers.length })}</h2>
      <p className="mt-1 text-xs text-[var(--text-muted)]">{t("statusPage.uptime.desc", locale)}</p>
      {servers.length === 0 ? (
        <p className="mt-4 text-sm text-[var(--text-secondary)]">{t("statusPage.uptime.empty", locale)}</p>
      ) : (
        <div className="mt-4 grid gap-6">
          {servers.map((server) => {
            const daysMap = new Map<string, UptimeDay>();
            (server.data || []).forEach((d) => {
              if (d.date) daysMap.set(String(d.date), d);
            });
            // Day cells follow the application time zone, like the rollup that fills them.
            const now = new Date();
            const days = Array.from({ length: 90 }, (_, i) => shiftAppTimeZoneDay(now, i - 89));
            const filled = days.map((start) => {
              const date = appTimeZoneDateKey(start);
              const sample = daysMap.get(date);
              const day = {
                uptimePercent: sample?.uptimePercent ?? 0,
                checkCount: sample?.checkCount ?? 0,
                onlineMinutes: sample?.onlineMinutes ?? 0,
                offlineMinutes: sample?.offlineMinutes ?? 0,
              };
              const expectedMinutes = dayCoverageMinutes(start, now);
              return { date, ...day, expectedMinutes, ...describeUptimeDay(day, expectedMinutes) };
            });
            const sla = calculateWeightedSla(server.data ?? []);
            const windowCoverage = calculateWindowCoverage(filled);
            return (
              <div key={server.id} data-card className="p-4">
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="ui-title-group">{server.name || t("statusPage.uptime.defaultServerName", locale)}</h3>
                  <div className="text-xs text-[var(--text-muted)]">
                    {t("statusPage.uptime.slaLabel", locale)} <span className="font-mono">{sla === null ? "—" : `${sla}%`}</span>
                    {windowCoverage ? (
                      <span className={windowCoverage.sufficient ? undefined : "text-[var(--warning)]"}>
                        {" · "}
                        {t("statusPage.uptime.coverage", locale, { coverage: windowCoverage.coveragePercent })}
                        {windowCoverage.sufficient ? "" : ` · ${t("statusPage.uptime.insufficient", locale)}`}
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1">
                  {filled.map((d) => (
                    <div
                      key={d.date}
                      className={`h-4 w-4 rounded ${getUptimeColorClass(d.uptimePercent, d.sampled, d.sufficient)} transition hover:z-10 hover:scale-125`}
                      title={
                        d.sampled
                          ? t("statusPage.uptime.dayTooltip", locale, {
                              date: d.date,
                              percent: d.uptimePercent,
                              checks: d.checkCount,
                              coverage: d.coveragePercent,
                            }) + (d.sufficient ? "" : ` · ${t("statusPage.uptime.insufficient", locale)}`)
                          : `${d.date}: ${t("statusPage.uptime.noSample", locale)}`
                      }
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Signed-in part of /status: component checks and the customer-scoped uptime
 * heatmaps. Rendered below the public board, never part of its data.
 */
export async function InternalStatusSection({ session }: { session: SessionPayload }) {
  if (!canReadInternalStatus(session)) return null;
  const locale = await getServerLocale();
  // The component checks count every customer's servers and storage nodes ("N VPS instances enabled"): they are for
  // the platform's administrators. A customer account sees its own uptime below.
  const showPlatformChecks = isGlobalTeamManager(session);
  const [uptimeData, status, selected] = await Promise.all([
    getAllUptimeDataInternal({ session }).catch((err) => {
      logger.error("Failed to fetch uptime data", err);
      return null;
    }),
    showPlatformChecks ? getPublicStatus() : Promise.resolve(null),
    currentCustomerLabel(session),
  ]);
  const customer = selected.name ?? t("nav.allCustomers", locale);
  if (!status) {
    return (
      <section aria-labelledby="internal-status-title" className="mt-10 border-t border-[var(--border)] pt-6">
        <h2 id="internal-status-title" className="ui-title-section">{t("statusPage.internal.title", locale)}</h2>
        <UptimeHeatmaps servers={uptimeData?.servers ?? []} customer={customer} locale={locale} />
      </section>
    );
  }
  return (
    <section aria-labelledby="internal-status-title" className="mt-10 border-t border-[var(--border)] pt-6">
      <h2 id="internal-status-title" className="ui-title-section">{t("statusPage.internal.title", locale)}</h2>
      <p className="mt-1 text-xs text-[var(--text-muted)]">{t("statusPage.internal.desc", locale)}</p>
      <div data-card className="mt-4 p-5">
        <div className="flex items-center gap-3">
          <span className={`inline-block h-3 w-3 rounded-full ${healthDotClass(status.summary.overall)}`} />
          <span className="text-lg font-medium text-[var(--text-primary)]">
            {t("statusPage.overallLabel", locale)}
            {healthLabel(status.summary.overall, locale)}
          </span>
        </div>
        <p className="mt-2 text-xs text-[var(--text-muted)]">
          {t("statusPage.updatedAt", locale)}
          {formatDateTime(status.generatedAt, locale)}
        </p>
      </div>
      {/* The checks count every customer's servers and storage nodes, whichever customer is selected. */}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <h3 className="ui-title-group">{t("statusPage.internal.checksTitle", locale)}</h3>
        <Badge tone="neutral">{t("common.scope.wholePlatform", locale)}</Badge>
      </div>
      <div className="mt-2 grid gap-3">
        {status.checks.map((c: SystemHealthCheck) => (
          <div key={c.id} data-card className="p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className={`inline-block h-2 w-2 rounded-full ${healthDotClass(c.status)}`} />
                <b className="text-sm text-[var(--text-primary)]">{translatedOr(`statusPage.check.${c.id}.label`, c.label, locale)}</b>
              </div>
              <span className={`text-xs ${c.status === "healthy" ? "text-[var(--success)]" : c.status === "warning" ? "text-[var(--warning)]" : "text-[var(--danger)]"}`}>
                {healthLabel(c.status, locale)}
              </span>
            </div>
            <p className="mt-1.5 text-sm text-[var(--text-secondary)]">
              {c.messageCode ? translatedOr(`statusPage.check.${c.id}.${c.messageCode}`, c.message, locale, c.params) : c.message}
            </p>
          </div>
        ))}
      </div>
      <UptimeHeatmaps servers={uptimeData?.servers ?? []} customer={customer} locale={locale} />
    </section>
  );
}
