const DEFAULT_GRACE_MS = 30 * 60_000;
const MIN_GRACE_MS = 60_000;
const MAX_GRACE_MS = 24 * 60 * 60_000;

/**
 * How late planned work may still be made up for. It is maintenance: after a long outage the 03:00 restart or cleanup
 * must not happen at noon, when the platform is back. `PLAYBOOK_CRON_GRACE_MINUTES` sets it for playbooks and scheduled
 * tasks alike, when it is a sane number of minutes.
 */
export function plannedRunGraceMs(raw: string | undefined = process.env.PLAYBOOK_CRON_GRACE_MINUTES): number {
  const minutes = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_GRACE_MS;
  return Math.min(MAX_GRACE_MS, Math.max(MIN_GRACE_MS, Math.round(minutes * 60_000)));
}

/** Whether work due at `dueAt` is too late at `now` to be made up for. */
export function isMissedRun(dueAt: Date, now: Date, graceMs: number = plannedRunGraceMs()): boolean {
  return now.getTime() - dueAt.getTime() > graceMs;
}
