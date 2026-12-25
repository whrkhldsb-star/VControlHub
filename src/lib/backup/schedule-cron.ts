import { CronExpressionParser } from "cron-parser";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";

/**
 * Why the scheduler cannot run a cron expression: "invalid" when a field is not cron or out of its range,
 * "neverDue" when every field is valid but the date they make never comes (31 February).
 */
export type CronExpressionProblem = "invalid" | "neverDue";

function parses(expression: string): boolean {
  try {
    CronExpressionParser.parse(expression, { currentDate: new Date(), tz: APP_TIME_ZONE });
    return true;
  } catch {
    return false;
  }
}

/**
 * What keeps the scheduler from running this expression, or null when it can: the one rule for the server's check
 * and the form's preview, so the preview never describes an expression the save will refuse. Browser-safe.
 */
export function cronExpressionProblem(expression: string): CronExpressionProblem | null {
  const trimmed = expression.trim();
  if (!trimmed) return "invalid";
  if (parses(trimmed)) return null;
  // The day of the month and the month each read on their own, so it is the date they make together that is refused.
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) return "invalid";
  const withAny = (index: number) => fields.map((field, at) => (at === index ? "*" : field)).join(" ");
  return parses(withAny(2)) && parses(withAny(3)) ? "neverDue" : "invalid";
}

export function isRunnableCronExpression(expression: string): boolean {
  return cronExpressionProblem(expression) === null;
}
