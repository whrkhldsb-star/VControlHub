// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("R10 Part A & Part B regression tests", () => {
	// ── B-P2-1: ITSM secretHeaders cannot be exfiltrated via URL change ────
	describe("B-P2-1 — ITSM secretHeaders protected on webhookUrl change", () => {
		it("requires explicit headers when webhookUrl changes and secretHeaders are stored", () => {
			const src = readText("src/lib/itsm/service-connections.ts");
			expect(src).toContain("missingSecretHeaders");
			expect(src).toContain("missingAccessToken || missingWebhookSecret || missingSecretHeaders");
		});
	});

	// ── B-P2-4: ITSM outbox repair head-only SQL ───────────────────────────
	describe("B-P2-4 — repairStrandedItsmOutboxHeads selects only true stranded heads in SQL", () => {
		it("filters out queued tails and events with active jobs before LIMIT", () => {
			const src = readText("src/lib/itsm/outbox.ts");
			expect(src).toContain("e.payload->>'predecessor' IS NULL");
			expect(src).toContain("p.status NOT IN ('ok', 'ignored')");
			expect(src).toContain("j.payload->>'eventId' = e.id");
		});
	});
});

// Behavioral mock test for A-P1-1 (reviewCommandRequest) & B-P2-1 (updateItsmConnection) & A-P2-3 (automation-service)
describe("R10 behavioral integration checks", () => {
	it("B-P2-1: updateItsmConnection rejects webhookUrl change when secretHeaders exist and headers are omitted", async () => {
		vi.resetModules();
		const { decryptCredentials, encryptCredentials } = await import("@/lib/itsm/service-internals");
		const encryptedCreds = encryptCredentials({
			webhookUrl: "https://vendor.example/hook",
			secretHeaders: { Authorization: "Bearer super-secret-key" },
		});
		let savedRow: Record<string, unknown> = {
			id: "conn_1",
			name: "Vendor",
			provider: "generic_webhook",
			direction: "outbound",
			enabled: true,
			teamId: "team_1",
			config: { webhookConfigured: true, webhookHost: "vendor.example", secretHeaderNames: ["Authorization"] },
			credentialsEnc: encryptedCreds,
			createdAt: new Date(),
			updatedAt: new Date(),
		};
		const updateManyMock = vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
			savedRow = { ...savedRow, ...data };
			return { count: 1 };
		});
		vi.doMock("@/lib/db", () => ({
			prisma: {
				itsmConnection: {
					findFirst: vi.fn().mockImplementation(async () => savedRow),
					findUnique: vi.fn().mockImplementation(async () => savedRow),
					updateMany: updateManyMock,
				},
				team: { findUnique: vi.fn().mockResolvedValue({ id: "team_1", deletedAt: null }) },
			},
		}));

		const { updateItsmConnection } = await import("@/lib/itsm/service-connections");
		const { ValidationError } = await import("@/lib/errors");

		// Omitting headers while repointing webhookUrl must fail
		await expect(
			updateItsmConnection(
				"conn_1",
				{ config: { webhookUrl: "https://attacker.example/steal" } },
				{ userId: "u1", roles: ["admin"], currentTeamId: "team_1" },
			),
		).rejects.toBeInstanceOf(ValidationError);
		expect(updateManyMock).not.toHaveBeenCalled();

		// Explicitly clearing headers while changing webhookUrl succeeds and drops old secretHeaders
		await expect(
			updateItsmConnection(
				"conn_1",
				{ config: { webhookUrl: "https://new-vendor.example/hook", headers: {} } },
				{ userId: "u1", roles: ["admin"], currentTeamId: "team_1" },
			),
		).resolves.toBeDefined();
		expect(updateManyMock).toHaveBeenCalledTimes(1);
		const savedCreds = decryptCredentials(String(savedRow.credentialsEnc));
		expect(savedCreds.webhookUrl).toBe("https://new-vendor.example/hook");
		expect(savedCreds.secretHeaders).toBeUndefined();
	});
});
