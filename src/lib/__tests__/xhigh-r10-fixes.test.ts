// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { maskedTailFromWindow } from "@/lib/command/target-output";
import { isCommandDerivedTitle } from "@/lib/audit/command-title";
import {
	COMPOSE_DATABASE_URL_PLACEHOLDER,
	resolveDatabaseConnectionString,
} from "@/lib/db/pg-adapter";
import {
	createPsqlMetaCommandFilter,
	pgConnection,
	pgDumpSchemaArgs,
	resolveComposeDatabaseUrl,
	stableInstallRoot,
} from "../../../scripts/lib/backup-common.mjs";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

async function runFilter(sql: string, options: { dropRestrictLines?: boolean; targetSchema?: string | null }) {
	const filter = createPsqlMetaCommandFilter(options);
	const out: string[] = [];
	async function* chunks() {
		yield Buffer.from(sql, "latin1");
	}
	for await (const chunk of filter(chunks())) {
		out.push(chunk.toString("latin1"));
	}
	return out.join("");
}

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
			const src = readText("src/lib/command/service-requests.ts");
			expect(src).toContain('id: { startsWith: "approval-" }');
			expect(src).toContain("existingReceipts.length > 0");
			expect(src).toContain('throw new ConflictError(t("backend.command.connectionChanged"))');
		});
	});

	// ── A-P2-2: revokeSessionToken touches User row for Serializable retry ─
	describe("A-P2-2 — revokeSessionToken writes a tuple update on User", () => {
		it("updates User row in place so SERIALIZABLE FOR UPDATE OF u conflicts with 40001", () => {
			const src = readText("src/lib/auth/session.ts");
			expect(src).toContain('UPDATE "User" SET "updatedAt" = "updatedAt" WHERE id = ${userId} RETURNING id');
		});
	});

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

	// ── A-P2-5: command-derived title redaction across non-audit views ─────
	describe("A-P2-5 — command-derived titles withheld when body is hidden", () => {
		it("detects first-line command-derived titles and preserves operator-written titles", () => {
			expect(isCommandDerivedTitle("mysql -uroot -pS3cr3t -e 'SELECT 1'", "mysql -uroot -pS3cr3t -e 'SELECT 1'\necho done")).toBe(true);
			expect(isCommandDerivedTitle("Restart database", "mysql -uroot -pS3cr3t -e 'SELECT 1'")).toBe(false);
		});

		it("wires isCommandDerivedTitle into command list/detail, dashboard, operation tasks, and ticket timeline", () => {
			for (const file of [
				"src/lib/command/service-requests.ts",
				"src/app/api/commands/route.ts",
				"src/app/dashboard-content.tsx",
				"src/lib/operation-task/service.ts",
				"src/lib/ticket/timeline.ts",
			]) {
				expect(readText(file), file).toContain("isCommandDerivedTitle");
			}
		});
	});

	// ── B-P1-1 & B-P1-3: pg_dump --schema scoping + restore schema guard ───
	describe("B-P1-1 & B-P1-3 — single-schema backup & restore isolation", () => {
		it("always passes --schema (including for public) so database-wide extensions/triggers/LOs are excluded", () => {
			expect(pgDumpSchemaArgs("public")).toEqual(["--schema", '"public"']);
			expect(pgDumpSchemaArgs("Hub")).toEqual(["--schema", '"Hub"']);
			expect(pgDumpSchemaArgs()).toEqual(["--schema", '"public"']);
		});

		it("creates missing custom target schema in restore.mjs resetSchemaSql before replaying filtered dump", () => {
			const restore = readText("scripts/restore.mjs");
			expect(restore).toContain("IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = s) THEN");
			expect(restore).toContain("EXECUTE format('CREATE SCHEMA %I', s);");
		});

		it("drops target-schema lifecycle DDL while preserving target objects and COPY data containing schema strings", async () => {
			const dump = [
				"SET statement_timeout = 0;",
				"SELECT pg_catalog.set_config('search_path', '', false);",
				"DROP SCHEMA IF EXISTS public;",
				"CREATE SCHEMA public;",
				"ALTER SCHEMA public OWNER TO postgres;",
				"COMMENT ON SCHEMA public IS 'standard public schema';",
				'CREATE TABLE public."User" (id text);',
				'COPY public."User" (id) FROM stdin;',
				"DROP SCHEMA tenant_b;",
				"CREATE TABLE tenant_b.notes (id text);",
				"\\.",
				"SELECT pg_catalog.setval('public.\"User_seq\"', 1, true);",
				"-- PostgreSQL database dump complete",
				"",
			].join("\n");

			const filtered = await runFilter(dump, { dropRestrictLines: true, targetSchema: "public" });
			expect(filtered).not.toContain("DROP SCHEMA IF EXISTS public;");
			expect(filtered).not.toContain("CREATE SCHEMA public;");
			expect(filtered).not.toContain("ALTER SCHEMA public OWNER TO postgres;");
			expect(filtered).not.toContain("COMMENT ON SCHEMA public");
			expect(filtered).toContain('CREATE TABLE public."User" (id text);');
			expect(filtered).toContain('COPY public."User" (id) FROM stdin;');
			// Inside COPY data, literal text mentioning another schema stays untouched
			expect(filtered).toContain("DROP SCHEMA tenant_b;");
		});

		it.each([
			"DROP SCHEMA IF EXISTS tenant_b;\n",
			'CREATE SCHEMA "TenantB";\n',
			"CREATE TABLE tenant_b.notes (id text);\n",
			'COPY tenant_b."User" (id) FROM stdin;\n\\.\n',
			"ALTER TABLE ONLY tenant_b.notes ADD PRIMARY KEY (id);\n",
			"DROP TABLE IF EXISTS tenant_b.notes;\n",
			"SELECT pg_catalog.setval('tenant_b.notes_id_seq', 4, true);\n",
			"SET search_path = tenant_b, pg_catalog;\n",
		])("refuses legacy unfiltered dump statement touching another schema: %s", async (stmt) => {
			await expect(
				runFilter(stmt, { dropRestrictLines: true, targetSchema: "public" }),
			).rejects.toThrow(/out-of-scope schema/i);
		});
	});

	// ── B-P1-2: Compose DATABASE_URL expansion + ENTRYPOINT ────────────────
	describe("B-P1-2 — Compose DATABASE_URL expansion for run/exec without clobbering custom URLs", () => {
		it("expands placeholder DATABASE_URL with percent-encoded credentials in both backup-common and pg-adapter", () => {
			const env = {
				VCH_COMPOSE_BUILD_DATABASE_URL: "1",
				DATABASE_URL: COMPOSE_DATABASE_URL_PLACEHOLDER,
				POSTGRES_USER: "custom/user",
				POSTGRES_PASSWORD: "p@ss/w#rd:1%",
				POSTGRES_HOST: "postgres",
				POSTGRES_PORT: "5432",
				POSTGRES_DB: "hub_prod",
			};
			const expected = "postgresql://custom%2Fuser:p%40ss%2Fw%23rd%3A1%25@postgres:5432/hub_prod";
			expect(resolveComposeDatabaseUrl(env)).toBe(expected);
			expect(resolveDatabaseConnectionString(COMPOSE_DATABASE_URL_PLACEHOLDER, env)).toBe(expected);

			const { connArgs, childEnv } = pgConnection(env);
			expect(connArgs).toEqual(["postgresql://custom%2Fuser@postgres:5432/hub_prod"]);
			expect(childEnv.PGPASSWORD).toBe("p@ss/w#rd:1%");
			expect(childEnv.DATABASE_URL).toBe(expected);
		});

		it("preserves explicit operator DATABASE_URL overrides", () => {
			const customUrl = "postgresql://ext_user:ext_pass@db.example.com:5432/ext_db?sslmode=require";
			const env = {
				VCH_COMPOSE_BUILD_DATABASE_URL: "1",
				DATABASE_URL: customUrl,
				POSTGRES_PASSWORD: "ignored",
			};
			expect(resolveComposeDatabaseUrl(env)).toBe(customUrl);
			expect(resolveDatabaseConnectionString(customUrl, env)).toBe(customUrl);
		});

		it("uses ENTRYPOINT in Dockerfile and exec \"$@\" for one-off commands in LF docker-entrypoint.sh", () => {
			const dockerfile = readText("Dockerfile");
			expect(dockerfile).toContain('ENTRYPOINT ["./docker-entrypoint.sh"]');
			expect(dockerfile).not.toContain('CMD ["./docker-entrypoint.sh"]');

			const ep = readText("docker-entrypoint.sh");
			expect(ep).not.toContain("\r\n");
			expect(ep).toContain('postgresql://vcontrolhub@postgres:5432/vcontrolhub');
			expect(ep).toContain('if [ "$#" -gt 0 ]; then\n  exec "$@"\nfi');
		});

		it("keeps env.ts and logging.ts free of pg/@prisma imports and resolves Compose placeholder in prisma.config.ts", () => {
			const envSrc = readText("src/lib/config/env.ts");
			const logSrc = readText("src/lib/logging.ts");
			const connSrc = readText("src/lib/db/connection-string.ts");
			for (const src of [envSrc, logSrc, connSrc]) {
				expect(src).not.toMatch(/from\s+["'](?:@prisma\/|pg\b|@\/lib\/db\/pg-adapter)/);
			}
			const prismaCfg = readText("prisma.config.ts");
			expect(prismaCfg).toContain("VCH_COMPOSE_BUILD_DATABASE_URL");
			expect(prismaCfg).toContain("postgresql://vcontrolhub@postgres:5432/vcontrolhub");
			expect(prismaCfg).not.toContain("@/lib/");
			expect(prismaCfg).not.toContain("./src/");
		});
	});

	// ── B-P2-1: ITSM secretHeaders cannot be exfiltrated via URL change ────
	describe("B-P2-1 — ITSM secretHeaders protected on webhookUrl change", () => {
		it("requires explicit headers when webhookUrl changes and secretHeaders are stored", () => {
			const src = readText("src/lib/itsm/service-connections.ts");
			expect(src).toContain("missingSecretHeaders");
			expect(src).toContain("missingAccessToken || missingWebhookSecret || missingSecretHeaders");
		});
	});

	// ── B-P2-2 & B-P2-3: Windows lock root + canonical root .env.local ─────
	describe("B-P2-2 & B-P2-3 — Windows versioned install lock and canonical root .env.local merge", () => {
		it("resolves stableInstallRoot for <root>/.vch-releases/current and checks it in backup.mjs", () => {
			const current = path.join("C:", "VControlHub", ".vch-releases", "current");
			expect(stableInstallRoot(current)).toBe(path.resolve(path.join("C:", "VControlHub")));
			expect(readText("scripts/backup.mjs")).toContain("stableInstallRoot(APP_DIR)");
		});

		it("merges ENCRYPTION_KEY into installRoot/.env.local's own contents in restore.mjs", () => {
			const src = readText("scripts/restore.mjs");
			expect(src).toContain('const rootEnvPath = path.join(installRoot, ".env.local")');
			expect(src).toContain("setRecoveryKey(previousRoot");
			expect(src).not.toContain("await fs.copyFile(stagedEnvLocal");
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

	// ── B-P2-5: Mixed-case ?schema= in migration + compatible checksums ────
	describe("B-P2-5 — migration avoids regnamespace case-folding and keeps compatible checksums", () => {
		it("uses pg_catalog.pg_namespace lookup and preserves all prior applied hashes", () => {
			const sql = readText("prisma/migrations/20260618100000_add_media_upload_sessions_55c/migration.sql");
			expect(sql).not.toContain("\r\n");
			expect(sql).not.toContain("::regnamespace");
			expect(sql).toContain("(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = current_schema())");

			const checker = readText("deploy/check-upgrade-migrations.mjs");
			expect(checker).toContain("726dbc797500287aec89fc333aa12d2a3a8b49eaf655643a9d499df4269e4a17");
			expect(checker).toContain("187cfea12743a506c609c65acef7d2d35b2d1a1358ab20168bbb58f66075e28b");
		});
	});

	// ── B-P2-6: sftp-ops maps FileOperationUncertainError explicitly ───────
	describe("B-P2-6 — sftp-ops surfaces FileOperationUncertainError", () => {
		it("returns FILE_OPERATION_UNCERTAIN with error.message instead of generic 502", () => {
			const src = readText("src/app/api/storage/sftp-ops/route.ts");
			expect(src).toContain("if (error instanceof FileOperationUncertainError)");
			expect(src).toContain('code: "FILE_OPERATION_UNCERTAIN"');
		});
	});

	// ── B-P2-7: Windows admin recovery scripts invoke tsx/cli directly ─────
	describe("B-P2-7 — recovery npm scripts avoid npx.cmd EINVAL on Windows", () => {
		it("uses process.execPath with require.resolve('tsx/cli') for all 4 recovery scripts", () => {
			const pkg = JSON.parse(readText("package.json")) as { scripts: Record<string, string> };
			for (const name of ["admin:reset-password", "admin:reset-2fa", "db:migrate-ssh-keys", "upload:recovery"]) {
				const script = pkg.scripts[name]!;
				expect(script, name).toContain("require.resolve('tsx/cli')");
				expect(script, name).toContain("spawnSync(process.execPath");
				expect(script, name).not.toContain("npx.cmd");
			}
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
		const tx = {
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
		vi.doMock("@/lib/ws/operation-task-events", () => ({
			publishOperationTasksUpdated: vi.fn(),
		}));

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
