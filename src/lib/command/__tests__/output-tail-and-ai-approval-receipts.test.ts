// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { maskedTailFromWindow } from "@/lib/command/target-output";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("R10 Part A & Part B regression tests", () => {
	// ── A-P2-4: Output-tail masking edge cases ─────────────────────────────
	describe("A-P2-4 — output-tail masking at window edges", () => {
		it("redacts trailing private-key base64 even when END falls inside SQL lookahead (insideKey=false)", () => {
			const key1Body = "MIIEowIBAAKCAQEAt0pS3cr3tKeyOneBodyLine1234567890ABCDEF";
			const key2Body = "MIIEowIBAAKCAQEAt0pS3cr3tKeyTwoBodyLine1234567890ABCDEF";
			const pem = [
				"-----BEGIN RSA PRIVATE KEY-----",
				key1Body,
				"-----END RSA PRIVATE KEY-----",
				"-----BEGIN RSA PRIVATE KEY-----",
				key2Body,
				"-----END RSA PRIVATE KEY-----",
				"tail-ok",
			].join("\n");

			// Simulate cutting inside key 1 where key 1's END falls within the 128-char lookahead
			// so SQL's inside_key returns false while key 1's base64 tail is still at the start of window.
			const cutOffset = pem.indexOf("t0pS3cr3tKeyOne");
			const windowText = pem.slice(cutOffset);
			const result = maskedTailFromWindow(windowText, true, false, 8_000)!;
			expect(result).not.toContain("KeyOne");
			expect(result).not.toContain("KeyTwo");
			expect(result).toContain("[REDACTED PRIVATE KEY]");
			expect(result).toContain("tail-ok");
		});

		it.each([
			"earer eyJhbGciOiJIUzI1NiJ9.SuperSecretPayload.Sig123456 next-line",
			"r eyJhbGciOiJIUzI1NiJ9.SuperSecretPayload.Sig123456 next-line",
			"asic dXNlcjpTdXBlclNlY3JldFBhc3N3b3Jk next-line",
			"oken ghp_SuperSecretTokenValue1234567890 next-line",
			"zation Bearer SuperSecretAuthHeaderToken1234 next-line",
		])("drops secret token following a mid-word auth-scheme fragment: %s", (windowText) => {
			const result = maskedTailFromWindow(windowText, true, false, 8_000)!;
			expect(result).not.toContain("SuperSecret");
			expect(result).toContain("next-line");
		});
	});

	// ── A-P1-1: reviewCommandRequest with existing AI endpoint receipts ────
	describe("A-P1-1 — approving AI PENDING_APPROVAL requests that already recorded endpoint receipts", () => {
		it("checks existing approval-% receipts instead of double-inserting and refuses repointed servers", () => {
			const src = readText("src/lib/command/request-approval.ts");
			expect(src).toContain('id: { startsWith: "approval-" }');
			expect(src).toContain("existingReceipts.length > 0");
			expect(src).toContain('throw new ConflictError(t("backend.command.connectionChanged"))');
		});
	});
});

// Behavioral mock test for A-P1-1 (reviewCommandRequest) & B-P2-1 (updateItsmConnection) & A-P2-3 (automation-service)
describe("R10 behavioral integration checks", () => {
	it("A-P1-1: reviewCommandRequest succeeds when AI PENDING_APPROVAL receipts match and refuses when server was repointed", async () => {
		vi.resetModules();
		const serverSnapshot = {
			host: "10.0.0.10",
			port: 22,
			username: "root",
			hostKeySha256: "sha256:pin1",
			managementMode: "DIRECT",
			agentTokenHash: null,
			teamId: "team_1",
			operatingSystem: "LINUX",
			connectionType: "SSH_KEY",
		};
		const { approvalReceiptId } = await import("@/lib/command/approval-identity");
		const existingId = approvalReceiptId("tgt_1", serverSnapshot);

		const executionLogFindMany = vi.fn().mockResolvedValue([{ id: existingId }]);
		const executionLogCreateMany = vi.fn();
		const commandTargetFindMany = vi.fn();
		const { commandContentSha256 } = await import("../reviewed-content");
		const content = { command: "uptime", teamId: "team_1", requesterId: "u_requester", serverIds: ["srv_1"] };
		const review = { sha256: commandContentSha256(content, 60_000), executionTimeoutMs: 60_000 };
		const tx = {
			$queryRaw: vi.fn(async (query: TemplateStringsArray) => {
				const sql = query.join("?");
				if (sql.includes("FROM command_requests")) return [{ ...content, review }];
				if (sql.includes("FROM command_targets")) return [{ id: "tgt_1", serverId: "srv_1", dispatchOrder: 0 }];
				return [{ value: "60000" }];
			}),
			commandRequest: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
			commandTarget: {
				updateMany: vi.fn().mockResolvedValue({ count: 1 }),
				findMany: commandTargetFindMany,
				findFirst: vi.fn().mockResolvedValue(null),
			},
			executionLog: {
				findMany: executionLogFindMany,
				createMany: executionLogCreateMany,
				create: vi.fn(),
			},
			commandApproval: { create: vi.fn().mockResolvedValue({ id: "app_1" }) },
		};
		vi.doMock("@/lib/db", () => ({
			prisma: {
				commandRequest: {
					findFirst: vi.fn().mockResolvedValue({
						id: "req_1",
						title: "AI command",
						command: "uptime",
						status: "PENDING_APPROVAL",
						requesterId: "u_requester",
						teamId: "team_1",
						idempotencyKey: "ai-hosted-action:act_1",
						policyEvidence: { reviewedCommand: review },
						scheduledTaskRuns: [],
					}),
					findUniqueOrThrow: vi.fn().mockResolvedValue({
						id: "req_1",
						title: "AI command",
						command: "uptime",
						status: "APPROVED",
						requesterId: "u_requester",
						teamId: "team_1",
					}),
				},
				aiHostedAction: { findFirst: vi.fn().mockResolvedValue(null) },
				$transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
			},
			isUniqueViolation: () => false,
		}));
		vi.doMock("@/lib/command/approval-policy-settings", () => ({
			getApprovalPolicySettings: vi.fn().mockResolvedValue({ commandSelfReview: "none" }),
			getScopedApprovalPolicies: vi.fn(),
		}));
		vi.doMock("@/lib/command/service-execution", () => ({
			cancelActiveCommandChild: vi.fn(),
			enqueueApprovedCommandExecution: vi.fn().mockResolvedValue(undefined),
		}));
		vi.doMock("@/lib/notification/service", () => ({
			notifyCommandPending: vi.fn().mockResolvedValue(undefined),
			notifyCommandResult: vi.fn().mockResolvedValue(undefined),
		}));
		vi.doMock("@/lib/notification/operation-task-events", () => ({ publishOperationTasksUpdated: vi.fn() }));

		const { reviewCommandRequest } = await import("@/lib/command/service-requests");
		const { ConflictError } = await import("@/lib/errors");

		// 1) Unchanged endpoint: approves cleanly without calling executionLog.createMany (no P2002)
		commandTargetFindMany.mockResolvedValue([{ id: "tgt_1", serverId: "srv_1", server: serverSnapshot }]);
		await expect(
			reviewCommandRequest(
				{ commandRequestId: "req_1", approverId: "u_reviewer", approved: true },
				{ userId: "u_reviewer", roles: ["admin"], currentTeamId: "team_1" },
			),
		).resolves.toBeDefined();
		expect(executionLogCreateMany).not.toHaveBeenCalled();

		// 2) Repointed endpoint: refuses approval with ConflictError
		commandTargetFindMany.mockResolvedValue([
			{ id: "tgt_1", serverId: "srv_1", server: { ...serverSnapshot, host: "10.0.0.99" } },
		]);
		await expect(
			reviewCommandRequest(
				{ commandRequestId: "req_1", approverId: "u_reviewer", approved: true },
				{ userId: "u_reviewer", roles: ["admin"], currentTeamId: "team_1" },
			),
		).rejects.toBeInstanceOf(ConflictError);
		expect(executionLogCreateMany).not.toHaveBeenCalled();
	});
});
