import { expect, it } from "vitest";
import { backupFailureSentence } from "../failure-sentence";
import { isRunnableCronExpression } from "../schedule-cron";
import { validateCronExpression } from "../schedule-policy";

it.each(["0 3 * * *", "*/15 * * * *", "0 2 * * 1-5"])("[P3-10] runs %s, by the same rule the form previews with", (expression) => {
	expect(isRunnableCronExpression(expression)).toBe(true);
	expect(validateCronExpression(expression)).toBe(expression);
});

it.each(["99 99 * * *", "0 24 * * *", "* * 32 * *", "not cron", ""])("[P3-10] refuses %j in the form and on the server alike", (expression) => {
	expect(isRunnableCronExpression(expression)).toBe(false);
	expect(() => validateCronExpression(expression)).toThrow();
});

it("says a failed backup's reason in one sentence, without the tool output after it", () => {
	expect(backupFailureSentence("pg_dump not found. Install PostgreSQL client tools or set PG_INSTALL_DIR.")).toBe("pg_dump not found.");
	expect(backupFailureSentence("tar.exe exited with code 2: tar (child): Cannot connect to E: resolve failed\nCommand: tar -czf E:\\x")).toBe(
		"tar.exe exited with code 2: tar (child): Cannot connect to E: resolve failed");
	expect(backupFailureSentence("  ")).toBeNull();
	expect(backupFailureSentence("x".repeat(300))).toHaveLength(200);
});
