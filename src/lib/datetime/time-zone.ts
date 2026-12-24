/**
 * Application-wide wall-clock timezone.
 *
 * Cron expressions are wall-clock schedules, while database timestamps are
 * absolute instants. Keep this value shared by schedule parsing, form input,
 * and date formatting so a deployment host's local timezone cannot alter a
 * saved schedule.
 */
const DEFAULT_APP_TIME_ZONE = "Asia/Shanghai";

function isSupportedTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Configurable: `APP_TIME_ZONE` for the server, `NEXT_PUBLIC_APP_TIME_ZONE`
 * for the browser bundle (inlined at build time; set both to the same value).
 * An unknown zone falls back to the default rather than breaking every date.
 */
function resolveAppTimeZone(): string {
  const candidate = (process.env.NEXT_PUBLIC_APP_TIME_ZONE || process.env.APP_TIME_ZONE || "").trim();
  return candidate && isSupportedTimeZone(candidate) ? candidate : DEFAULT_APP_TIME_ZONE;
}

export const APP_TIME_ZONE = resolveAppTimeZone();

const LOCAL_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

type WallClockParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
};

const wallClockFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getWallClockFormatter(timeZone: string) {
  let formatter = wallClockFormatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    wallClockFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function wallClockAsUtc(date: Date, timeZone: string): number {
  const values = Object.fromEntries(
    getWallClockFormatter(timeZone)
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  ) as Record<string, number>;
  const { year, month, day, hour, minute, second } = values;
  if (
    year === undefined
    || month === undefined
    || day === undefined
    || hour === undefined
    || minute === undefined
    || second === undefined
  ) {
    throw new RangeError(`Could not extract wall-clock fields for timezone ${timeZone}`);
  }
  return Date.UTC(
    year,
    month - 1,
    day,
    hour,
    minute,
    second,
    date.getUTCMilliseconds(),
  );
}

function parseWallClock(value: string): WallClockParts {
  const match = LOCAL_DATE_TIME_RE.exec(value.trim());
  if (!match) {
    throw new RangeError("Expected a local date and time in YYYY-MM-DDTHH:mm format");
  }
  const [, year, month, day, hour, minute, second = "0", fraction = ""] = match;
  const parsed = {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(hour),
    minute: Number(minute),
    second: Number(second),
    millisecond: Number((fraction + "000").slice(0, 3)),
  };
  const candidate = new Date(
    Date.UTC(
      parsed.year,
      parsed.month - 1,
      parsed.day,
      parsed.hour,
      parsed.minute,
      parsed.second,
      parsed.millisecond,
    ),
  );
  if (
    candidate.getUTCFullYear() !== parsed.year ||
    candidate.getUTCMonth() !== parsed.month - 1 ||
    candidate.getUTCDate() !== parsed.day ||
    candidate.getUTCHours() !== parsed.hour ||
    candidate.getUTCMinutes() !== parsed.minute ||
    candidate.getUTCSeconds() !== parsed.second
  ) {
    throw new RangeError("Invalid calendar date or time");
  }
  return parsed;
}

/**
 * Interpret a native `<input type="datetime-local">` value in `timeZone`.
 * Native inputs have no IANA timezone support; using this conversion prevents
 * the browser's local timezone from silently changing a one-off schedule.
 */
export function zonedDateTimeToDate(value: string, timeZone = APP_TIME_ZONE): Date {
  const wallClock = parseWallClock(value);
  const desiredWallClockAsUtc = Date.UTC(
    wallClock.year,
    wallClock.month - 1,
    wallClock.day,
    wallClock.hour,
    wallClock.minute,
    wallClock.second,
    wallClock.millisecond,
  );

  // Convert the desired wall-clock fields to an instant. Repeating the offset
  // calculation handles zones whose DST offset changes around the candidate.
  let instant = desiredWallClockAsUtc;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const observedWallClockAsUtc = wallClockAsUtc(new Date(instant), timeZone);
    instant = desiredWallClockAsUtc - (observedWallClockAsUtc - instant);
  }

  if (wallClockAsUtc(new Date(instant), timeZone) !== desiredWallClockAsUtc) {
    throw new RangeError("This local time does not exist in the configured timezone");
  }
  return new Date(instant);
}

export function zonedDateTimeToIso(value: string, timeZone = APP_TIME_ZONE): string {
  return zonedDateTimeToDate(value, timeZone).toISOString();
}

export type WallClockDate = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

/** The calendar date and time `date` shows on a clock in the application time zone. */
export function wallClockInAppTimeZone(date = new Date(), timeZone = APP_TIME_ZONE): WallClockDate {
  const values = Object.fromEntries(
    getWallClockFormatter(timeZone)
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  ) as Record<string, number>;
  return {
    year: values.year ?? 1970,
    month: values.month ?? 1,
    day: values.day ?? 1,
    hour: values.hour ?? 0,
    minute: values.minute ?? 0,
    second: values.second ?? 0,
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * `date` as a `datetime-local` field shows it (`YYYY-MM-DDTHH:mm`) on a clock in the application time zone: what
 * `zonedDateTimeToIso` reads back.
 */
export function appTimeZoneDateTimeLocal(date: Date, timeZone = APP_TIME_ZONE): string {
  const wall = wallClockInAppTimeZone(date, timeZone);
  return `${wall.year}-${pad2(wall.month)}-${pad2(wall.day)}T${pad2(wall.hour)}:${pad2(wall.minute)}`;
}

/** A stored time for a `datetime-local` field; empty for none. */
export function isoToAppDateTimeLocal(iso: string | null | undefined): string {
  const date = iso ? new Date(iso) : null;
  return date && !Number.isNaN(date.getTime()) ? appTimeZoneDateTimeLocal(date) : "";
}

/** `YYYY-MM-DD` of `date` in the application time zone: the key a day bucket is filed under. */
export function appTimeZoneDateKey(date = new Date(), timeZone = APP_TIME_ZONE): string {
  const wall = wallClockInAppTimeZone(date, timeZone);
  return `${wall.year}-${pad2(wall.month)}-${pad2(wall.day)}`;
}

/**
 * Resolve the first valid instant of local calendar date `dateKey` (`YYYY-MM-DD`)
 * in `timeZone`. On normal days this is `00:00`, while on DST spring-forward days
 * that skip midnight (e.g. `America/Santiago` on 2026-09-06, which begins at 01:00)
 * it returns the exact first local instant of that date instead of throwing.
 */
function startOfCalendarDateInTimeZone(dateKey: string, timeZone = APP_TIME_ZONE): Date {
  try {
    return zonedDateTimeToDate(`${dateKey}T00:00`, timeZone);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) throw new RangeError(`Invalid calendar date key: ${dateKey}`);
  const utcMidnight = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  // Any IANA timezone offset sits within [-14h, +14h]; scan a safe [-18h, +18h] bracket.
  let lo = utcMidnight - 18 * 60 * 60 * 1000;
  let hi = utcMidnight + 18 * 60 * 60 * 1000;
  while (appTimeZoneDateKey(new Date(lo), timeZone) >= dateKey) {
    lo -= 6 * 60 * 60 * 1000;
  }
  while (appTimeZoneDateKey(new Date(hi), timeZone) < dateKey) {
    hi += 6 * 60 * 60 * 1000;
  }
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (appTimeZoneDateKey(new Date(mid), timeZone) < dateKey) lo = mid;
    else hi = mid;
  }
  // Align to exact first millisecond (usually whole second) of `dateKey`.
  let exact = hi;
  while (exact > lo && appTimeZoneDateKey(new Date(exact - 1), timeZone) === dateKey) {
    exact -= 1;
  }
  return new Date(exact);
}

/** The instant the application-time-zone day containing `date` starts. */
export function startOfDayInAppTimeZone(date = new Date(), timeZone = APP_TIME_ZONE): Date {
  return startOfCalendarDateInTimeZone(appTimeZoneDateKey(date, timeZone), timeZone);
}

/** The instant the application-time-zone month containing `date` starts. */
export function startOfMonthInAppTimeZone(date = new Date(), timeZone = APP_TIME_ZONE): Date {
  const wall = wallClockInAppTimeZone(date, timeZone);
  return startOfCalendarDateInTimeZone(`${wall.year}-${pad2(wall.month)}-01`, timeZone);
}

/**
 * The start of the application-time-zone day `days` calendar days away from
 * the day containing `date`. Calendar arithmetic, so a daylight-saving change
 * in between never shifts the result off midnight.
 */
export function shiftAppTimeZoneDay(date: Date, days: number, timeZone = APP_TIME_ZONE): Date {
  const wall = wallClockInAppTimeZone(date, timeZone);
  const shifted = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + days));
  const key = `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
  return startOfCalendarDateInTimeZone(key, timeZone);
}

