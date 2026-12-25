import { describe, expect, it } from "vitest";
import { parseBillingCsvRows } from "@/lib/cost/cloud-billing/adapters";

describe("Round 14 full-system audit regressions", () => {
  it("strips NUL bytes from cloud-billing CSV cells before persistence", () => {
    const csv = "date,amount,currency,product,notes\n2026-11-01,12.50,USD,EC2\u0000Instance,monthly\u0000bill\n";
    const parsed = parseBillingCsvRows(csv, {
      currency: "USD",
      providerLabel: "AWS",
    });
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]?.productCode).not.toContain("\u0000");
    expect(parsed.items[0]?.notes).not.toContain("\u0000");
  });
});
