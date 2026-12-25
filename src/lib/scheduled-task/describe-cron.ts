type Translate = (key: string, vars?: Record<string, string | number>) => string;

const NUMBER = /^\d+$/;

/**
 * Plain-language reading of the common five-field cron shapes, in the
 * viewer's language. Returns null for anything else (and for malformed
 * input) so callers decide what to show instead of a guessed sentence.
 */
export function describeCron(expression: string, t: Translate): string | null {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [min, hour, day, month, dow] = parts as [string, string, string, string, string];
  if (month !== "*" || day !== "*") return null;
  const time = () => `${hour}:${min.padStart(2, "0")}`;
  if (dow === "*") {
    if (min.startsWith("*/") && NUMBER.test(min.slice(2)) && hour === "*") return t("scheduledTasks.cron.everyMinutes", { minutes: min.slice(2) });
    if (min === "0" && hour === "*") return t("scheduledTasks.cron.hourly");
    if (NUMBER.test(min) && hour.startsWith("*/") && NUMBER.test(hour.slice(2))) return t("scheduledTasks.cron.everyHours", { hours: hour.slice(2), minute: min.padStart(2, "0") });
    if (NUMBER.test(min) && NUMBER.test(hour)) return t("scheduledTasks.cron.daily", { time: time() });
    return null;
  }
  if (NUMBER.test(dow) && NUMBER.test(min) && NUMBER.test(hour)) {
    return t("scheduledTasks.cron.weekly", { weekday: t(`scheduledTasks.weekday.${Number(dow) % 7}`), time: time() });
  }
  return null;
}

export function isFiveFieldCron(expression: string): boolean {
  return expression.trim().split(/\s+/).length === 5;
}

/** The values one cron field matches within [min, max], or null when the field is not plain numbers, ranges, lists and steps. */
function cronFieldValues(field: string, min: number, max: number): number[] | null {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) return null;
    const [, range, stepText] = match as unknown as [string, string, string | undefined];
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) return null;
    let from = min;
    let to = max;
    if (range !== "*") {
      const [start, end] = range.split("-");
      from = Number(start);
      // "5/15" means "from 5, every 15"; a bare number is that one value.
      to = end !== undefined ? Number(end) : stepText !== undefined ? max : from;
    }
    if (from < min || to > max || from > to) return null;
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values.size > 0 ? [...values].sort((a, b) => a - b) : null;
}

/**
 * The shortest gap, in minutes, between two runs of a five-field expression on a day it runs at all (the day,
 * month and weekday fields only decide which days those are). Null when the minute or hour field uses a form this
 * does not read (names, `L`, `?`): callers then say nothing rather than guess.
 */
export function minCronIntervalMinutes(expression: string): number | null {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minutes = cronFieldValues(parts[0]!, 0, 59);
  const hours = cronFieldValues(parts[1]!, 0, 23);
  if (!minutes || !hours) return null;
  const times = hours.flatMap((hour) => minutes.map((minute) => hour * 60 + minute));
  if (times.length === 1) return 24 * 60;
  let shortest = times[0]! + 24 * 60 - times[times.length - 1]!;
  for (let index = 1; index < times.length; index += 1) shortest = Math.min(shortest, times[index]! - times[index - 1]!);
  return shortest;
}

/** At or under this many minutes between runs, approving every run by hand is more than anyone keeps up with. */
export const SHORT_APPROVAL_INTERVAL_MINUTES = 15;

/** A recurring schedule this frequent, combined with approval for every run. */
export function isShortIntervalWithApproval(task: { scheduleType?: string | null; cronExpression: string; approvalRequired?: boolean }): boolean {
  if (task.approvalRequired === false || (task.scheduleType ?? "CRON") !== "CRON") return false;
  const interval = minCronIntervalMinutes(task.cronExpression);
  return interval !== null && interval <= SHORT_APPROVAL_INTERVAL_MINUTES;
}

/** The five fields of a cron expression, in order, with the numbers each accepts. */
const CRON_FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "weekday", min: 0, max: 7 },
] as const;

export type CronFieldName = (typeof CRON_FIELDS)[number]["name"];

/**
 * What is wrong with a cron expression as typed, found before anything is sent: not five fields, or a field that
 * is not cron at all or whose numbers fall outside its range ("60" minutes, "25" hours, a step of 0). Null when
 * nothing is found here; names (MON, JAN) and the special characters (L, W, #, ?) are left to the server, which
 * parses the whole expression.
 */
export function cronExpressionProblem(expression: string): { kind: "fields" } | { kind: "field"; field: CronFieldName } | null {
  const parts = expression.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) return { kind: "fields" };
  for (let index = 0; index < CRON_FIELDS.length; index += 1) {
    const part = parts[index]!;
    const field = CRON_FIELDS[index]!;
    if (!/^[A-Za-z0-9*,/?#-]+$/.test(part)) return { kind: "field", field: field.name };
    if (/^[\d*,/-]+$/.test(part) && cronFieldValues(part, field.min, field.max) === null) return { kind: "field", field: field.name };
  }
  return null;
}
