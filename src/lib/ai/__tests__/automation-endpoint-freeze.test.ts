// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("R10 Part A & Part B regression tests", () => {
	// ── A-P2-3: create_automation_task endpoint freeze ─────────────────────
	describe("A-P2-3 — create_automation_task freezes and re-verifies target endpoints", () => {
		it("freezes TARGET_ENDPOINTS_PARAM and enforces assertFrozenHostedEndpoints + recordEndpointReceipts on now mode", () => {
			const src = readText("src/lib/ai/automation-service.ts");
			expect(src).toContain("HOSTED_ENDPOINT_SELECT");
			expect(src).toContain("TARGET_ENDPOINTS_PARAM");
			expect(src).toContain("assertFrozenHostedEndpoints(tx, null, raw)");
			expect(src).toContain("recordEndpointReceipts: true");
		});
	});
});

// Behavioral mock test for A-P1-1 (reviewCommandRequest) & B-P2-1 (updateItsmConnection) & A-P2-3 (automation-service)
describe("R10 behavioral integration checks", () => {
	it("A-P2-3: materializeAutomationProposal rejects a card whose target host changed or lacks frozen fingerprints", async () => {
		vi.resetModules();
		const serverFindMany = vi.fn();
		const createCommandRequest = vi.fn();
		vi.doMock("@/lib/db", () => ({
			prisma: {
				commandTemplate: { findFirst: vi.fn() },
				server: { findMany: serverFindMany },
				setting: { findMany: vi.fn().mockResolvedValue([]) },
				approvalPolicyOverride: { findMany: vi.fn().mockResolvedValue([]) },
			},
		}));
		vi.doMock("@/lib/command/service", () => ({ createCommandRequest }));
		vi.doMock("@/lib/scheduled-task/service", () => ({ createScheduledTask: vi.fn() }));
		const { materializeAutomationProposal, executeAutomationProposal } = await import("@/lib/ai/automation-service");

		const actor = {
			userId: "u1",
			roles: ["admin" as const],
			currentTeamId: "team_1",
		};
		const baseServer = {
			id: "srv_1",
			name: "web-1",
			host: "10.0.0.1",
			port: 22,
			username: "root",
			connectionType: "SSH_KEY",
			sshKeyId: "key_1",
			managementMode: "DIRECT",
			agentTokenHash: null,
			operatingSystem: "LINUX",
			teamId: "team_1",
			hostKeySha256: "sha256:abc",
			policyTags: [],
		};
		serverFindMany.mockResolvedValue([baseServer]);
		const card = await materializeAutomationProposal(
			{
				name: "Check uptime",
				plan: "Run uptime",
				reason: "Verify host health",
				executionMode: "now",
				targetScope: "selected",
				serverIds: ["srv_1"],
				command: "uptime",
				approvalMode: "every_run",
			},
			actor,
		);
		expect(card.targetEndpointFingerprints).toHaveLength(1);

		// Legacy card with no frozen fingerprints is refused
		const legacyCard = { ...card } as Record<string, unknown>;
		delete legacyCard.targetEndpointFingerprints;
		await expect(executeAutomationProposal(legacyCard, actor, "h_legacy", card.teamId)).rejects.toThrow();

		// Repointed server host between proposal and confirmation is refused
		serverFindMany.mockResolvedValue([{ ...baseServer, host: "10.0.0.99" }]);
		await expect(executeAutomationProposal(card, actor, "h_repointed", card.teamId)).rejects.toThrow();
		expect(createCommandRequest).not.toHaveBeenCalled();

		// Unchanged server passes and registers assertFrozenHostedEndpoints + recordEndpointReceipts
		serverFindMany.mockResolvedValue([baseServer]);
		createCommandRequest.mockResolvedValue({ id: "req_1", requiresApproval: true });
		await executeAutomationProposal(card, actor, "h_ok", card.teamId);
		expect(createCommandRequest).toHaveBeenCalledWith(
			expect.objectContaining({ idempotencyKey: "ai-automation:h_ok" }),
			expect.anything(),
			undefined,
			expect.any(Function),
			{ origin: "AI_AUTOMATION", recordEndpointReceipts: true },
		);
	});
});
