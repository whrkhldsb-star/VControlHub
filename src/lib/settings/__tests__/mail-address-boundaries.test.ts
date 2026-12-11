// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTING_VALUE_SCHEMAS } from "@/lib/settings/schema";
import { isValidEmail } from "@/app/settings/field-schema-core";

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("shard 1 boundary regressions", () => {
  it("checks the same sender and recipient boundaries in the form and import schema", () => {
    for (const [value, valid] of [["Operations <alerts@example.com>", true], ["local@example.", false],
      ["local@.com", false], ["a@b.c\u2028x", false], ["x".repeat(100_000), false]] as const) {
      expect(isValidEmail(value)).toBe(valid);
      for (const key of ["smtp.from", "smtp.alertRecipients"] as const) {
        expect(SETTING_VALUE_SCHEMAS[key]!.safeParse(value).success).toBe(valid);
      }
    }
  });
});
