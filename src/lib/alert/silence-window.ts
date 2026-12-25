import { wallClockInAppTimeZone } from "@/lib/datetime/time-zone";

const SILENCE_WINDOW_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * True when `now` falls inside any `HH:mm-HH:mm` silence window.
 *
 * Windows are wall-clock times in the application time zone (APP_TIME_ZONE,
 * as every schedule in the app), not the host's: on a UTC host "00:00-08:00"
 * used to silence 08:00-16:00 Beijing time. `start === end` means "all day".
 */
export function isNowInAlertSilenceWindow(windows: readonly string[], now: Date = new Date()): boolean {
  if (windows.length === 0) return false;
  const wall = wallClockInAppTimeZone(now);
  const currentMinutes = wall.hour * 60 + wall.minute;
  for (const window of windows) {
    const match = SILENCE_WINDOW_PATTERN.exec(window);
    if (!match) continue;
    const start = Number(match[1]) * 60 + Number(match[2]);
    const end = Number(match[3]) * 60 + Number(match[4]);
    if (start === end) return true;
    if (start < end) {
      if (currentMinutes >= start && currentMinutes < end) return true;
    } else if (currentMinutes >= start || currentMinutes < end) {
      return true;
    }
  }
  return false;
}
