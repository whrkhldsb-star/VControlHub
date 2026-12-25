import { appTimeZoneDateKey } from "@/lib/datetime/time-zone";

/** How many months the cost page compares. */
const HISTORY_MONTHS = 12;

const numberOf = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const nameOf = (month: number) => `${Math.floor(month / 12)}-${String((month % 12) + 1).padStart(2, "0")}`;

/**
 * The twelve months `month` is compared within, oldest first. They end with the current month, and stay the same
 * while one month after another is opened; an earlier month stands in the twelve before those, and so on.
 */
export function historyMonths(month: string, today = appTimeZoneDateKey().slice(0, 7)): string[] {
  const behind = numberOf(today) - numberOf(month);
  const last = numberOf(today) - Math.floor(behind / HISTORY_MONTHS) * HISTORY_MONTHS;
  return Array.from({ length: HISTORY_MONTHS }, (_, index) => nameOf(last - HISTORY_MONTHS + 1 + index));
}
