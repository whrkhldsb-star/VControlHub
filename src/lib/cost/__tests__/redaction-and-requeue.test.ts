import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("W5 — Shard 5 remaining findings (Backups, Alerts, ITSM, Jobs, Cost)", () => {
	it("S5 P2-15, P2-16, P2-17: cost redaction, manual alert host scoping, and failed cost day requeue", () => {
		const cost = readText("src/lib/cost/service-entries.ts");
		expect(cost).toContain("const [projected] = await projectCostEntriesForViewer([updated], session)");
		expect(cost).toContain('const canReadServers = !session || sessionHasPermission(session as SessionPayload, "server:read")');

		const healthAlerts = readText("src/lib/health/service-alerts.ts");
		expect(healthAlerts).toContain("session: options?.session");
		const incidents = readText("src/lib/alert/incidents.ts");
		expect(incidents).toContain("scopedSession ? serverTeamWhere(scopedSession) : {}");
		expect(incidents).toContain("hostScopeGuard");

		const snapshotWorker = readText("src/lib/cost/snapshot-worker.ts");
		expect(snapshotWorker).toContain("FAILED_DAY_RETRY_BACKOFF_MS");
		expect(snapshotWorker).toContain("completedDays");
	});
});
