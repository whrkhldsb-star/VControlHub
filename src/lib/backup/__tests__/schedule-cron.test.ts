import { expect, it } from "vitest";
import { backupFailureSentence } from "../failure-sentence";
import { cronExpressionProblem, isRunnableCronExpression } from "../schedule-cron";
import { validateCronExpression } from "../schedule-policy";

it.each(["0 3 * * *", "*/15 * * * *", "0 2 * * 1-5"])("[P3-10] runs %s, by the same rule the form previews with", (expression) => {
  expect(isRunnableCronExpression(expression)).toBe(true);
  expect(validateCronExpression(expression)).toBe(expression);
});

it.each(["99 99 * * *", "0 24 * * *", "* * 32 * *", "not cron", ""])("[P3-10] refuses %j in the form and on the server alike", (expression) => {
  expect(isRunnableCronExpression(expression)).toBe(false);
  expect(() => validateCronExpression(expression)).toThrow();
});

it.each(["0 0 31 2 *", "0 0 30 2 *", "0 0 31 4 *"])("[G-10] says %j names a date that never comes, not that a field is out of range", (expression) => {
  expect(cronExpressionProblem(expression)).toBe("neverDue");
  expect(() => validateCronExpression(expression)).toThrow(/2 月 31 日|31 February/);
});

it("still runs 29 February, which comes every four years, and calls an out-of-range field invalid", () => {
  expect(cronExpressionProblem("0 0 29 2 *")).toBeNull();
  expect(cronExpressionProblem("0 0 32 1 *")).toBe("invalid");
  expect(cronExpressionProblem("0 0 31 13 *")).toBe("invalid");
});

it("says a failed backup's reason in one sentence, without the tool output after it", () => {
  expect(backupFailureSentence("pg_dump not found. Install PostgreSQL client tools or set PG_INSTALL_DIR.")).toBe("pg_dump not found.");
  expect(backupFailureSentence("tar.exe exited with code 2: tar (child): Cannot connect to E: resolve failed\nCommand: tar -czf E:\\x")).toBe(
    "tar.exe exited with code 2: tar (child): Cannot connect to E: resolve failed");
  expect(backupFailureSentence("  ")).toBeNull();
  expect(backupFailureSentence("x".repeat(300))).toHaveLength(200);
});
