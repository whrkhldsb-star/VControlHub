import { expect, it } from "vitest";
import { drillConnection, rehearseRestore } from "../lib/restore-drill.mjs";

const DATABASE_URL = "postgresql://app@production/platform";

it.each([
  "postgresql://drill@host/platform",
  "postgresql://app@other/postgres",
  "postgresql://drill@host/postgres?dbname=live",
  "postgresql://drill@host/postgres?host=other",
  "postgresql://drill@host/postgres?service=other",
  "postgresql://drill@host/postgres?schema=other",
  "postgresql://drill@host/postgres?options=-csearch_path=other",
])("refuses ambiguous drill targets and application credentials (%s)", BACKUP_DRILL_DATABASE_URL => {
  expect(() => drillConnection({ DATABASE_URL, BACKUP_DRILL_DATABASE_URL })).toThrow(/dedicated/);
});

it("accepts a dedicated maintenance login with SSL", () => {
  const BACKUP_DRILL_DATABASE_URL = "postgresql://drill@host/postgres?sslmode=verify-full";
  expect(drillConnection({ DATABASE_URL, BACKUP_DRILL_DATABASE_URL }).href).toBe(BACKUP_DRILL_DATABASE_URL);
});

it("honours a lost lease before opening anything", async () => {
  const signal = AbortSignal.abort(new Error("lease ended"));
  await expect(rehearseRestore({ type: "DATABASE", appDir: "", archive: "", checksum: "", signal })).rejects.toThrow("lease ended");
});
