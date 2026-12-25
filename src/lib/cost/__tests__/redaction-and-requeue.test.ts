import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

// Cost redaction and the failed-day retry are tested by behaviour (server-fee-redaction.test.ts,
// snapshot-worker.test.ts). This check of the manual alert escalation stays until the alert domain has one.
describe("W5 — Shard 5 remaining findings (Backups, Alerts, ITSM, Jobs, Cost)", () => {
  it("S5 P2-16: a manual alert evaluation escalates only the caller's hosts", () => {
    const healthAlerts = readText("src/lib/health/service-alerts.ts");
    expect(healthAlerts).toContain("session: options?.session");
    const incidents = readText("src/lib/alert/incidents.ts");
    expect(incidents).toContain("scopedSession ? serverTeamWhere(scopedSession) : {}");
    expect(incidents).toContain("hostScopeGuard");
  });
});
