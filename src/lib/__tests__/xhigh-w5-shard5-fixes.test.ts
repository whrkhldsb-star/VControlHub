// @vitest-environment node
import { createCipheriv, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { listAlertRules } from "@/lib/alert/service";
import { decryptFeishuEventPayload, normalizeInboundTicket } from "@/lib/itsm/adapters";
import { isSensitiveHeaderName, resolveRuntimeConfig, splitConfigSecrets, toConnectionRecord } from "@/lib/itsm/service-internals";

const db = vi.hoisted(() => ({ alertRule: { findMany: vi.fn() }, server: { findMany: vi.fn() }, userServerAccess: { findFirst: vi.fn() } }));
vi.mock("@/lib/db", () => ({ prisma: db }));

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("W5 — Shard 5 remaining findings (Backups, Alerts, ITSM, Jobs, Cost)", () => {
	it("S5 P1-5: dispatchDueVpsBackupSchedules filters server.enabled=true before ordering and limiting", () => {
		const src = readText("src/lib/backup/vps-backup-schedule-service.ts");
		expect(src).toContain("server: { enabled: true, ...liveCustomerRowsWhere() }");
	});

	it("S5 P1-6: alert rules scope listAlertRules, edit existing coverage, and deleteAlertRule to readable servers", async () => {
		const rule = (id: string, serverIds: string[], enabled = true) => ({ id, teamId: "a", serverIds, enabled });
		db.alertRule.findMany.mockResolvedValue([
			rule("eligible", ["one", "two"]), rule("missing", ["one", "gone"]), rule("moved", ["one", "transferred"]),
			rule("team-wide", []), rule("disabled-unbound", [], false),
		]);
		const owned = [{ id: "one", teamId: "a" }, { id: "two", teamId: "a" }];
		// An all-customer admin can read the transferred server, but it no longer belongs to this rule.
		db.server.findMany.mockResolvedValueOnce([...owned, { id: "transferred", teamId: "b" }]);
		expect((await listAlertRules({ userId: "admin", roles: ["admin"], currentTeamId: null })).map(r => r.id))
			.toEqual(["eligible", "team-wide", "disabled-unbound"]);
		db.userServerAccess.findFirst.mockResolvedValueOnce({ serverId: "denied" });
		db.server.findMany.mockResolvedValueOnce(owned);
		expect((await listAlertRules({ userId: "operator", roles: ["operator"], currentTeamId: "a" })).map(r => r.id))
			.toEqual(["eligible", "disabled-unbound"]);

		const src = readText("src/lib/alert/service.ts");
		expect(src).toContain("narrowingDisabledUnbound");
		expect(src).toContain("await assertServerIdsInTeam(current.serverIds, session, db)");
		expect(src).toContain("await assertServerIdsInTeam(row.serverIds, session, tx)");
	});

	it("S5 P2-10: offsite catch-up sweeps propagate AbortSignal through worker, loops, and S3 client", () => {
		expect(readText("src/lib/backup/job-worker.ts")).toContain("retryPendingVpsOffsiteUploads({ signal })");
		expect(readText("src/lib/backup/offsite-uploader.ts")).toContain("input.signal?.throwIfAborted()");
		expect(readText("src/lib/backup/vps-backup-service.ts")).toContain("options.signal?.throwIfAborted()");
		expect(readText("src/lib/storage/offsite/s3-client.ts")).toContain("AbortSignal.any(");
	});

	it("S5 P2-11: ITSM splits webhook URL and sensitive headers into encrypted secrets and redacts API responses", () => {
		expect(isSensitiveHeaderName("Authorization")).toBe(true);
		expect(isSensitiveHeaderName("X-API-Key")).toBe(true);
		expect(isSensitiveHeaderName("X-Custom-Label")).toBe(false);

		const split = splitConfigSecrets({
			webhookUrl: "https://hooks.slack.com/services/T000/B000/SECRETTOKEN",
			headers: { Authorization: "Bearer super-secret", "X-Team": "ops" },
			createOnInbound: true,
		});
		expect(split.webhookUrl).toBe("https://hooks.slack.com/services/T000/B000/SECRETTOKEN");
		expect(split.secretHeaders).toEqual({ Authorization: "Bearer super-secret" });
		expect(split.publicConfig).toEqual({
			createOnInbound: true,
			webhookConfigured: true,
			webhookHost: "hooks.slack.com",
			headers: { "X-Team": "ops" },
			secretHeaderNames: ["Authorization"],
		});

		const runtime = resolveRuntimeConfig(split.publicConfig, {
			webhookUrl: split.webhookUrl,
			secretHeaders: split.secretHeaders,
		});
		expect(runtime.webhookUrl).toBe("https://hooks.slack.com/services/T000/B000/SECRETTOKEN");
		expect(runtime.headers).toEqual({ "X-Team": "ops", Authorization: "Bearer super-secret" });

		// Even a legacy row storing plaintext webhookUrl & Authorization header in config is redacted by toConnectionRecord
		const record = toConnectionRecord({
			id: "conn1",
			name: "Legacy",
			provider: "generic_webhook",
			direction: "outbound",
			enabled: true,
			credentialsEnc: "",
			config: {
				webhookUrl: "https://hooks.example.test/secret-token-123",
				headers: { Authorization: "Bearer leaked-token", "X-Safe": "1" },
			},
			teamId: "t1",
			lastOutboundAt: null,
			lastInboundAt: null,
			lastError: null,
			createdById: "u1",
			createdAt: new Date("2026-01-01T00:00:00Z"),
			updatedAt: new Date("2026-01-01T00:00:00Z"),
		});
		expect(record.config.webhookUrl).toBeUndefined();
		expect(record.config.webhookConfigured).toBe(true);
		expect(record.config.webhookHost).toBe("hooks.example.test");
		expect(record.config.headers).toEqual({ "X-Safe": "1" });
		expect(record.config.secretHeaderNames).toEqual(["Authorization"]);
		expect(readText("src/app/itsm/itsm-page-client.tsx")).not.toContain("row.config.webhookUrl");
	});

	it("S5 P2-12: DingTalk and Feishu native inbound payloads and encrypted Feishu envelopes normalize cleanly", () => {
		const dt = normalizeInboundTicket(
			{ msgId: "dt-msg-42", msgtype: "text", text: { content: "Disk full on web-01" } },
			"dingtalk",
		);
		expect(dt.externalId).toBe("dt-msg-42");
		expect(dt.title).toBe("Disk full on web-01");
		expect(dt.description).toBe("Disk full on web-01");

		const fsEvent = normalizeInboundTicket(
			{
				header: { event_id: "evt-99", event_type: "im.message.receive_v1" },
				event: { message: { message_id: "om_12345", content: JSON.stringify({ text: "Nginx 502 on edge-02" }) } },
			},
			"feishu",
		);
		expect(fsEvent.externalId).toBe("om_12345");
		expect(fsEvent.title).toBe("Nginx 502 on edge-02");
		expect(fsEvent.eventType).toBe("im.message.receive_v1");

		// Round-trip AES-256-CBC Feishu encrypted payload decryption
		const encryptKey = "feishu-test-encrypt-key";
		const key = createHash("sha256").update(encryptKey).digest();
		const iv = Buffer.alloc(16, 7);
		const cipher = createCipheriv("aes-256-cbc", key, iv);
		const plain = JSON.stringify({ type: "url_verification", challenge: "chal-abc" });
		const enc = Buffer.concat([iv, cipher.update(plain, "utf8"), cipher.final()]).toString("base64");
		expect(decryptFeishuEventPayload(enc, encryptKey)).toEqual({
			type: "url_verification",
			challenge: "chal-abc",
		});
		expect(readText("src/lib/itsm/service-inbound.ts")).toContain('providerLower === "feishu"');
	});

	it("S5 P2-13 & P2-14: maintenance exempts itsm.outbound from 7d abandonment, repairs stranded heads, and preserves unresolved review jobs", () => {
		const mw = readText("src/lib/job/maintenance-worker.ts");
		expect(mw).toContain('type: { not: "itsm.outbound" }');
		expect(mw).toContain("repairStrandedItsmOutboxHeads");
		expect(readText("src/lib/itsm/outbox.ts")).toContain("export async function repairStrandedItsmOutboxHeads");
		expect(readText("src/lib/job/service-maintenance.ts")).toContain("reviewEventIds");
	});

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
