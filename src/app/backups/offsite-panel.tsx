import { ButtonLink } from "@/components/action-button";
import { Badge, Notice } from "@/components/ui-primitives";
import { Disclosure } from "@/components/ui/disclosure";
import type { TeamSession } from "@/lib/auth/team-scope";
import { formatBackupSize, offsiteHistory } from "@/lib/backup/service";
import { APP_TIME_ZONE, formatDateTime } from "@/lib/datetime/format";
import { wallClockInAppTimeZone } from "@/lib/datetime/time-zone";
import type { Locale, TFn } from "@/lib/i18n/core";
import { createLogger } from "@/lib/logging";
import { computeNextRun } from "@/lib/scheduled-task/service";
import { loadOffsiteConfig } from "@/lib/settings/offsite";
import { OffsiteDryRunButton } from "./offsite-dry-run-button";

const logger = createLogger("backups:offsite");

function nextPushWindow(hour: number) {
  const cron = `0 ${hour} * * *`;
  const next = computeNextRun(cron);
  // The worker matches the configured wall-clock hour. A DST jump can skip it entirely.
  return wallClockInAppTimeZone(next).hour === hour ? next : computeNextRun(cron, next);
}

export async function loadOffsitePanel(session: TeamSession) {
  try {
    const config = await loadOffsiteConfig();
    if (!config) return null;
    const nextPush = config.enabled ? nextPushWindow(config.dailyWindowHour) : null;
    return { config, nextPush, ...await offsiteHistory(config, session) };
  } catch (error) {
    logger.warn("Failed to load offsite backup settings or history", error);
    return null;
  }
}

export function OffsitePanel({ t, locale, state, canManageSettings, failures }: {
  t: TFn;
  locale: Locale;
  state: Awaited<ReturnType<typeof loadOffsitePanel>>;
  canManageSettings: boolean;
  failures: number;
}) {
  const config = state?.config;
  return (
    <Disclosure className="mb-5" title={t("backupsPage.section.offsite")} description={t("backupsPage.offsite.description")}>
      {canManageSettings && (
        <div className="mb-3 flex justify-end">
          <ButtonLink href="/settings#offsite" size="sm" variant="secondary">
            {t("backupsPage.offsite.openSettings", { section: t("settingsPage.tab.storage") })}
          </ButtonLink>
        </div>
      )}
      {state && config ? (
        <div className="grid gap-3 text-xs text-[var(--text-secondary)] [overflow-wrap:anywhere] md:grid-cols-2">
          <p>
            <Badge tone="neutral" className="mr-2">
              {config.enabled ? t("backupsPage.offsite.status.enabled") : t("backupsPage.offsite.dryRunDisabled")}
            </Badge>
            {t("backupsPage.offsite.provider", { provider: config.provider })}
          </p>
          {state.endpoint && <p>{t("settingsClient.field.offsite.endpoint.label")} · {state.endpoint}</p>}
          {config.bucket && <p>{t("backupsPage.offsite.bucket", { bucket: config.bucket })}</p>}
          {config.region && <p>{t("backupsPage.offsite.region", { region: config.region })}</p>}
          <p>{t("backupsPage.offsite.window", { hour: String(config.dailyWindowHour).padStart(2, "0"), zone: APP_TIME_ZONE })}</p>
          <p>{t("backupsPage.offsite.retention", { days: config.retentionDays })}</p>
          {state.nextPush && <p>{t("backupsPage.offsite.nextPush", { time: formatDateTime(state.nextPush, locale) })}</p>}
          <p>{t("backupsPage.offsite.verified", { time: formatDateTime(state.verifiedAt, locale, t("backupsPage.overview.latestNone")) })}</p>
          {state.usage && <>
            <p>{t("backupsPage.offsite.usage", { count: state.usage.copies, size: formatBackupSize(state.usage.bytes) })}</p>
            <p>{state.usage.projectedBytes === null ? t("backupsPage.offsite.noEstimate")
              : t("backupsPage.offsite.estimate", { days: state.usage.sampleDays, retention: config.retentionDays, size: formatBackupSize(state.usage.projectedBytes) })}</p>
          </>}
          {failures > 0 && <p className="text-[var(--danger)]">{t("backupsPage.failure.offsite.label")} · {t("backupsPage.failures.itemCount", { count: failures })}</p>}
        </div>
      ) : <Notice tone="danger" compact>{t("backupsPage.offsite.loadFailed")}</Notice>}
      <div className="mt-3">
        <OffsiteDryRunButton key={state?.lastTest?.time ?? state?.endpoint} lastTest={state?.lastTest} />
      </div>
    </Disclosure>
  );
}
