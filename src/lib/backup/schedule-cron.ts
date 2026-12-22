import { CronExpressionParser } from "cron-parser";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";

/**
 * Whether the scheduler can run this cron expression: the one rule for the server's check and the form's preview,
 * so the preview never describes an expression the save will refuse. Browser-safe.
 */
export function isRunnableCronExpression(expression: string): boolean {
	const trimmed = expression.trim();
	if (!trimmed) return false;
	try {
		CronExpressionParser.parse(trimmed, { currentDate: new Date(), tz: APP_TIME_ZONE });
		return true;
	} catch {
		return false;
	}
}
