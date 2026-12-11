import { describe, expect, it } from "vitest";

import { startOfDayInAppTimeZone } from "@/lib/datetime/time-zone";
import { buildPortableDeploymentPackage } from "@/lib/deploy-export/service";

describe("W6 — Shard 6 & Backup/Deploy/Prisma/TimeZone audit fixes", () => {
	it("Shard 5 P2-7 & P2-18: deploy-export publishes PID + checks .restore.lock, and DST midnight-skip dates resolve cleanly", () => {
		const pkg = buildPortableDeploymentPackage({ domain: "panel.example.org", appName: "myhub" });
		const script = pkg.files["deploy.sh"];
		expect(script).toContain('printf "%s\\n" "$$" > "$DEPLOY_LOCK"');
		expect(script).toContain("$RESTORE_LOCK/owner");

		// America/Santiago springs forward from 00:00 -> 01:00 on 2026-09-06 (midnight does not exist)
		const instant = startOfDayInAppTimeZone(new Date("2026-09-06T15:00:00Z"), "America/Santiago");
		expect(instant).toBeInstanceOf(Date);
		expect(Number.isNaN(instant.getTime())).toBe(false);
		expect(instant.toISOString()).toBe("2026-09-06T04:00:00.000Z");
	});
});
