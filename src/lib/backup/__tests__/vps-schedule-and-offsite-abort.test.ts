import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("W5 — Shard 5 remaining findings (Backups, Alerts, ITSM, Jobs, Cost)", () => {
	it("S5 P1-5: dispatchDueVpsBackupSchedules filters server.enabled=true before ordering and limiting", () => {
		const src = readText("src/lib/backup/vps-backup-schedule-service.ts");
		expect(src).toContain("server: { enabled: true, ...liveCustomerRowsWhere() }");
	});

	it("S5 P2-10: offsite catch-up sweeps propagate AbortSignal through worker, loops, and S3 client", () => {
		expect(readText("src/lib/backup/job-worker.ts")).toContain("retryPendingVpsOffsiteUploads({ signal })");
		expect(readText("src/lib/backup/offsite-uploader.ts")).toContain("input.signal?.throwIfAborted()");
		expect(readText("src/lib/backup/vps-backup-service.ts")).toContain("options.signal?.throwIfAborted()");
		expect(readText("src/lib/storage/offsite/s3-client.ts")).toContain("AbortSignal.any(");
	});
});
