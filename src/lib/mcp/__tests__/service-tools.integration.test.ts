// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const runIntegration = vi.hoisted(() => process.env.RUN_DATABASE_INTEGRATION_TESTS === "1");
const runDirectServerCommand = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notification/service", () => ({
	notifyCommandPending: vi.fn(async () => {}), notifyCommandResult: vi.fn(async () => {}), notifyCommandRequest: vi.fn(async () => {}),
}));
// No server is contacted: the reads answer with what a systemd host prints.
vi.mock("@/lib/command/direct-channel", () => ({ runDirectServerCommand }));

import { prisma } from "@/lib/db";
import { hashApiToken } from "@/lib/auth/api-token-verification";
import { syncBuiltinIdentityTemplates } from "@/lib/auth/identity-template-service";
import { getApprovalPolicySettings } from "@/lib/command/approval-policy-settings";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";
import { buildServiceCommand } from "@/lib/server-services";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { handleMcpPost } from "../endpoint";

const HUB = "https://hub.test";
const unit = (id: string) => `Id=${id}\nDescription=${id}\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nActiveEnterTimestamp=Mon 2026-12-21 06:12:44 UTC`;
const listing = (ids: string[]) => `${ids.map(unit).join("\n\n")}\n@@vch-unit-files@@\n${ids.map((id) => `${id} enabled enabled`).join("\n")}\n`;
const ORDINARY_HOST = listing(["nginx.service", "postgresql.service", "sshd.service"]);
const PLATFORM_HOST = listing(["vcontrolhub-next.service", "vcontrolhub-worker.service", "vcontrolhub-ssh-ws.service", "postgresql.service", "nginx.service"]);

describe.runIf(runIntegration)("MCP service tools against PostgreSQL", () => {
	const prefix = `mcpsvc-${randomUUID()}`;
	const [teamA, teamB] = [`${prefix}-a`, `${prefix}-b`];
	const [owner, outsider] = [`${prefix}-u`, `${prefix}-w`];
	const serverA = { id: `${prefix}-sa`, name: `${prefix}-web` };
	const serverB = { id: `${prefix}-sb`, name: `${prefix}-other` };
	const tokens: Record<"execute" | "create", { plaintext: string; id: string; name: string }> = {} as never;

	async function issueToken(label: string, scopes: string[]) {
		const plaintext = `whr_${randomUUID().replaceAll("-", "")}`;
		const name = `${prefix}-${label}`;
		const row = await prisma.apiToken.create({ data: {
			name, tokenHash: hashApiToken(plaintext), tokenPrefix: plaintext.slice(0, 8), tokenSuffix: plaintext.slice(-6), scopes, createdBy: owner, teamId: teamA,
		} });
		return { plaintext, id: row.id, name };
	}

	async function call(token: string, name: string, args: Record<string, unknown>) {
		const request = new Request(`${HUB}/api/mcp`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
		});
		const response = await withApiCopyLocale("en", () => handleMcpPost(request, {
			requestId: "req-int", publicOrigin: HUB,
			links: { commandRequest: (id) => `${HUB}/requests?requestId=${id}`, page: (path) => `${HUB}${path}` },
			spendCommandBudget: async () => ({ allowed: true, retryAfterMs: 0 }),
		}));
		const body = await response.json();
		expect(body.error).toBeUndefined();
		const text = body.result.content[0].text as string;
		return body.result.isError ? { failure: text, value: undefined } : { failure: undefined, value: JSON.parse(text) };
	}

	const request = (id: string) => prisma.commandRequest.findUniqueOrThrow({ where: { id }, include: { targets: true } });

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await syncBuiltinIdentityTemplates();
		await prisma.team.createMany({ data: [{ id: teamA, slug: teamA, name: teamA }, { id: teamB, slug: teamB, name: teamB }] });
		for (const [id, team] of [[owner, teamA], [outsider, teamB]] as const) {
			await prisma.user.create({ data: { id, username: id, passwordHash: "not-a-login-hash", status: "ACTIVE", mustChangePassword: false, currentTeamId: team,
				teamMembership: { create: { teamId: team, identityTemplateId: "identity:customer_admin" } } } });
		}
		for (const [server, team] of [[serverA, teamA], [serverB, teamB]] as const) {
			await prisma.server.create({ data: { ...server, teamId: team, host: "192.0.2.10", username: "deploy", onboardingStatus: "READY", tags: [],
				connectionType: "PASSWORD", password: "fixture", hostKeySha256: "SHA256:fixture" } });
		}
		tokens.execute = await issueToken("execute", ["server:read", "command:read", "command:create", "command:execute"]);
		tokens.create = await issueToken("create", ["server:read", "command:read", "command:create"]);
		expect((await getApprovalPolicySettings({ fresh: true })).commandApprovalPolicy).toBe("never");
	});

	beforeEach(() => {
		runDirectServerCommand.mockReset();
		runDirectServerCommand.mockResolvedValue({ ok: true, transport: "ssh", result: { stdout: ORDINARY_HOST, stderr: "", exitCode: 0 } });
	});

	afterAll(async () => {
		const users = [owner, outsider];
		await prisma.job.deleteMany({ where: { createdBy: { in: users } } });
		await prisma.auditLog.deleteMany({ where: { actorId: { in: users } } });
		await prisma.commandRequest.deleteMany({ where: { requesterId: { in: users } } });
		await prisma.apiToken.deleteMany({ where: { createdBy: { in: users } } });
		await prisma.server.deleteMany({ where: { id: { in: [serverA.id, serverB.id] } } });
		await prisma.user.deleteMany({ where: { id: { in: users } } });
		await prisma.team.deleteMany({ where: { id: { in: [teamA, teamB] } } });
		await prisma.$disconnect();
	});

	it("[MCP-SVC] files a restart as the services page files it, on run_command's path, with the token named in the entry", async () => {
		const { value } = await call(tokens.execute.plaintext, "change_service", { server: serverA.name, service: "nginx.service", action: "restart", reason: "mcpsvc 502s", waitSeconds: 0 });
		expect(value).toMatchObject({ status: "RUNNING", waitingForApproval: false, riskLevel: "medium", url: `${HUB}/requests?requestId=${value.id}` });
		const row = await request(value.id);
		const expected = buildServiceCommand({ operatingSystem: "LINUX", osDialect: null, username: "deploy" }, "restart", "nginx.service");
		expect(row).toMatchObject({ origin: "API", requesterId: owner, teamId: teamA, decisionSource: "POLICY_DIRECT", title: expected.title, command: expected.command, reason: "mcpsvc 502s" });
		expect(row.targets.map((target) => target.serverId)).toEqual([serverA.id]);
		const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "command.submit", detail: { path: ["commandRequestId"], equals: row.id } } });
		expect(audit).toMatchObject({ actorId: owner, teamId: teamA });
		expect(audit.detail).toMatchObject({ tokenId: tokens.execute.id, tokenName: tokens.execute.name, title: "Restart service: nginx.service", serverNames: [serverA.name] });
		// A change reads nothing first unless it might take the platform down.
		expect(runDirectServerCommand).not.toHaveBeenCalled();
	});

	it("[MCP-SVC] files the change for approval when the token lacks command:execute", async () => {
		const { value } = await call(tokens.create.plaintext, "change_service", { server: serverA.id, service: "nginx.service", action: "start", waitSeconds: 0 });
		expect(value).toMatchObject({ status: "PENDING_APPROVAL", waitingForApproval: true, approvalReason: "no_execute_permission" });
	});

	it("[MCP-SVC] sends a severe change and stopping what the platform stands on to a person even with command:execute", async () => {
		const severe = (await call(tokens.execute.plaintext, "change_service", { server: serverA.id, service: "sshd.service", action: "stop", waitSeconds: 0 })).value;
		expect(severe).toMatchObject({ status: "PENDING_APPROVAL", riskLevel: "high", approvalReason: "risk_acknowledgement" });
		// On an ordinary host the same database stops at once; on the platform's own host a person decides.
		const ordinary = (await call(tokens.execute.plaintext, "change_service", { server: serverA.id, service: "postgresql.service", action: "stop", waitSeconds: 0 })).value;
		expect(ordinary).toMatchObject({ waitingForApproval: false });
		runDirectServerCommand.mockResolvedValue({ ok: true, transport: "ssh", result: { stdout: PLATFORM_HOST, stderr: "", exitCode: 0 } });
		const platform = (await call(tokens.execute.plaintext, "change_service", { server: serverA.id, service: "postgresql.service", action: "stop", waitSeconds: 0 })).value;
		expect(platform).toMatchObject({ status: "PENDING_APPROVAL", waitingForApproval: true });
		expect((await request(platform.id)).title).toBe("Stop service: postgresql.service");
	});

	it("[MCP-SVC] rests a watched service it stops, and a list records what it saw on the marks", async () => {
		await prisma.serverServiceWatch.create({ data: { serverId: serverA.id, name: "nginx.service", markedById: owner } });
		const listed = (await call(tokens.create.plaintext, "list_services", { server: serverA.name })).value;
		expect(listed).toMatchObject({ counts: { watched: 1 }, services: [{ name: "nginx.service", watched: { down: false, resting: false } }] });
		expect(await prisma.serverServiceWatch.findFirstOrThrow({ where: { serverId: serverA.id, name: "nginx.service" } })).toMatchObject({ state: "running" });
		const watched = () => prisma.serverServiceWatch.findFirstOrThrow({ where: { serverId: serverA.id, name: "nginx.service" } });
		// It waits for a person: nothing has stopped, so the service is watched as before.
		const asked = (await call(tokens.create.plaintext, "change_service", { server: serverA.id, service: "nginx.service", action: "stop", waitSeconds: 0 })).value;
		expect(await watched()).toMatchObject({ resting: false, restCommandId: asked.id });
		await call(tokens.create.plaintext, "list_services", { server: serverA.name });
		expect(await watched()).toMatchObject({ resting: false, restCommandId: asked.id });
		// Approved, it rests from the next look on.
		await prisma.commandRequest.update({ where: { id: asked.id }, data: { status: "RUNNING" } });
		await call(tokens.create.plaintext, "list_services", { server: serverA.name });
		expect(await watched()).toMatchObject({ resting: true, restCommandId: asked.id });
		const stop = (await call(tokens.execute.plaintext, "change_service", { server: serverA.id, service: "nginx.service", action: "stop", waitSeconds: 0 })).value;
		expect(await watched()).toMatchObject({ resting: true, restCommandId: stop.id });
	});

	it("[MCP-SVC] answers a server of another customer like an unknown one, by name and by id", async () => {
		for (const server of [serverB.name, serverB.id]) {
			expect((await call(tokens.execute.plaintext, "change_service", { server, service: "nginx.service", action: "restart" })).failure).toContain("No server this token may operate");
			expect((await call(tokens.execute.plaintext, "list_services", { server })).failure).toContain("No server this token may operate");
		}
		expect(await prisma.commandTarget.count({ where: { serverId: serverB.id } })).toBe(0);
		expect(runDirectServerCommand).not.toHaveBeenCalled();
	});
});
