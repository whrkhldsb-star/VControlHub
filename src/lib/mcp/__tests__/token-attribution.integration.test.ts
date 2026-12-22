// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const runIntegration = vi.hoisted(() => process.env.RUN_DATABASE_INTEGRATION_TESTS === "1");
vi.mock("@/lib/notification/service", () => ({
	notifyCommandPending: vi.fn(async () => {}), notifyCommandResult: vi.fn(async () => {}), notifyCommandRequest: vi.fn(async () => {}),
}));

import { prisma } from "@/lib/db";
import { hashApiToken } from "@/lib/auth/api-token-verification";
import { forgetRecordedRefusalsForTests, recordRefusedApiToken, REFUSED_API_TOKEN_ACTION } from "@/lib/auth/bearer-token-refusals";
import { syncBuiltinIdentityTemplates } from "@/lib/auth/identity-template-service";
import { loadApiTokenOwnerSession } from "@/lib/auth/owner-session";
import { getCommandRequestDetailForViewer } from "@/lib/command/service";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { handleMcpPost } from "../endpoint";

const HUB = "https://hub.test";

describe.runIf(runIntegration)("which API token filed a command, and which withdrawn token is still presented", () => {
	const prefix = `w6b-${randomUUID()}`;
	const team = `${prefix}-t`;
	const owner = `${prefix}-u`;
	const server = { id: `${prefix}-s`, name: `${prefix}-web` };

	async function issueToken(name: string, extra: { revokedAt?: Date; expiresAt?: Date } = {}) {
		const plaintext = `whr_${randomUUID().replaceAll("-", "")}`;
		const row = await prisma.apiToken.create({ data: {
			name, tokenHash: hashApiToken(plaintext), tokenPrefix: plaintext.slice(0, 8), tokenSuffix: plaintext.slice(-6),
			scopes: ["server:read", "command:read", "command:create"], createdBy: owner, teamId: team, ...extra,
		} });
		return { plaintext, id: row.id, hint: `${row.tokenPrefix}…${row.tokenSuffix}` };
	}

	function post(token: string, name: string, args: Record<string, unknown>) {
		const request = new Request(`${HUB}/api/mcp`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
		});
		return withApiCopyLocale("en", () => handleMcpPost(request, {
			requestId: "req-int", publicOrigin: HUB,
			links: { commandRequest: (id) => `${HUB}/requests?requestId=${id}`, page: (path) => `${HUB}${path}` },
			spendCommandBudget: async () => ({ allowed: true, retryAfterMs: 0 }),
		}));
	}

	const refusals = (tokenId: string) =>
		prisma.auditLog.findMany({ where: { action: REFUSED_API_TOKEN_ACTION, detail: { path: ["tokenId"], equals: tokenId } } });

	async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
		for (let attempt = 0; ; attempt += 1) {
			const value = await read();
			if (done(value) || attempt >= 40) return value;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await syncBuiltinIdentityTemplates();
		await prisma.team.create({ data: { id: team, slug: team, name: team } });
		await prisma.user.create({ data: { id: owner, username: owner, passwordHash: "not-a-login-hash", status: "ACTIVE", mustChangePassword: false, currentTeamId: team,
			teamMembership: { create: { teamId: team, identityTemplateId: "identity:customer_admin" } } } });
		await prisma.server.create({ data: { ...server, teamId: team, host: "192.0.2.10", username: "fixture", onboardingStatus: "READY", tags: [],
			connectionType: "PASSWORD", password: "fixture", hostKeySha256: "SHA256:fixture" } });
	});

	afterAll(async () => {
		const tokenIds = (await prisma.apiToken.findMany({ where: { createdBy: owner }, select: { id: true } })).map((row) => row.id);
		await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: owner }, { action: REFUSED_API_TOKEN_ACTION, teamId: team }] } });
		await prisma.job.deleteMany({ where: { createdBy: owner } });
		await prisma.commandRequest.deleteMany({ where: { requesterId: owner } });
		await prisma.apiToken.deleteMany({ where: { id: { in: tokenIds } } });
		await prisma.server.deleteMany({ where: { id: server.id } });
		await prisma.user.deleteMany({ where: { id: owner } });
		await prisma.team.deleteMany({ where: { id: team } });
		await prisma.$disconnect();
	});

	it("[F3] keeps the token with the request, shows its name and hint but not its id, and names it in the submit and cancel entries", async () => {
		const token = await issueToken(`${prefix}-claude`);
		const body = await (await post(token.plaintext, "run_command", { servers: [server.name], command: "uptime", waitSeconds: 0 })).json();
		const filed = JSON.parse(body.result.content[0].text) as { id: string; status: string };
		// Without command:execute the request waits for a person.
		expect(filed.status).toBe("PENDING_APPROVAL");
		const row = await prisma.commandRequest.findUniqueOrThrow({ where: { id: filed.id } });
		expect(row.policyEvidence).toMatchObject({
			apiToken: { id: token.id, name: `${prefix}-claude`, tokenPrefix: token.plaintext.slice(0, 8), tokenSuffix: token.plaintext.slice(-6) },
		});
		// Renamed and revoked later: the request keeps the name it was filed under.
		await prisma.apiToken.update({ where: { id: token.id }, data: { name: `${prefix}-renamed`, revokedAt: new Date() } });
		const detail = await getCommandRequestDetailForViewer((await loadApiTokenOwnerSession(owner, team))!, filed.id);
		expect(detail?.apiToken).toEqual({ name: `${prefix}-claude`, hint: token.hint });
		expect(JSON.stringify(detail?.apiToken)).not.toContain(token.id);

		const submit = await prisma.auditLog.findFirstOrThrow({ where: { action: "command.submit", detail: { path: ["commandRequestId"], equals: filed.id } } });
		expect(submit.detail).toMatchObject({
			tokenId: token.id, tokenName: `${prefix}-claude`, tokenPrefix: token.plaintext.slice(0, 8), tokenSuffix: token.plaintext.slice(-6),
		});

		const canceller = await issueToken(`${prefix}-codex`);
		const cancelled = await (await post(canceller.plaintext, "cancel_command", { id: filed.id })).json();
		expect(JSON.parse(cancelled.result.content[0].text)).toMatchObject({ status: "CANCELLED" });
		const cancel = await prisma.auditLog.findFirstOrThrow({ where: { action: "command.cancel", detail: { path: ["commandRequestId"], equals: filed.id } } });
		expect(cancel.detail).toMatchObject({ tokenId: canceller.id, tokenName: `${prefix}-codex`, tokenSuffix: canceller.plaintext.slice(-6) });
	});

	it("[F3] records a revoked, expired or disowned token that is still presented, once per token and hour, with the same 401", async () => {
		forgetRecordedRefusalsForTests();
		const revoked = await issueToken(`${prefix}-revoked`, { revokedAt: new Date() });
		const expired = await issueToken(`${prefix}-expired`, { expiresAt: new Date(Date.now() - 60_000) });
		for (const token of [revoked, expired]) {
			for (let attempt = 0; attempt < 3; attempt += 1) {
				const response = await post(token.plaintext, "list_servers", {});
				expect(response.status).toBe(401);
				expect(response.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
			}
		}
		const revokedRows = await eventually(() => refusals(revoked.id), (rows) => rows.length > 0);
		expect(revokedRows).toHaveLength(1);
		expect(revokedRows[0]).toMatchObject({ actorType: "SYSTEM", severity: "WARNING", teamId: team });
		expect(revokedRows[0]!.detail).toMatchObject({
			tokenName: `${prefix}-revoked`, tokenPrefix: revoked.plaintext.slice(0, 8), tokenSuffix: revoked.plaintext.slice(-6),
			refusal: "revoked", username: owner, ip: expect.any(String),
		});
		expect((await eventually(() => refusals(expired.id), (rows) => rows.length > 0)).map((row) => (row.detail as { refusal: string }).refusal))
			.toEqual(["expired"]);

		// Another process, or this one after a restart, finds the record of the last hour and adds none.
		const refusal = { tokenId: revoked.id, name: "n", tokenPrefix: "p", tokenSuffix: "s", ownerId: owner, ownerUsername: owner, teamId: team, reason: "revoked" as const };
		expect(await Promise.all([1, 2, 3].map(() => recordRefusedApiToken(refusal, "192.0.2.1")))).toEqual([false, false, false]);
		// An hour later the token is recorded again.
		expect(await recordRefusedApiToken(refusal, "192.0.2.1", new Date(Date.now() + 61 * 60_000))).toBe(true);

		// The owner disabled: their valid token is refused and recorded too.
		const live = await issueToken(`${prefix}-live`);
		await prisma.user.update({ where: { id: owner }, data: { status: "DISABLED" } });
		try {
			expect((await post(live.plaintext, "list_servers", {})).status).toBe(401);
			const rows = await eventually(() => refusals(live.id), (found) => found.length > 0);
			expect(rows.map((row) => (row.detail as { refusal: string }).refusal)).toEqual(["owner_disabled"]);
		} finally {
			await prisma.user.update({ where: { id: owner }, data: { status: "ACTIVE" } });
		}
	});

	it("[F3] records nothing for a string that matches no token, and only one of several concurrent first refusals", async () => {
		forgetRecordedRefusalsForTests();
		const before = await prisma.auditLog.count({ where: { action: REFUSED_API_TOKEN_ACTION } });
		expect((await post(`whr_${randomUUID().replaceAll("-", "")}`, "list_servers", {})).status).toBe(401);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await prisma.auditLog.count({ where: { action: REFUSED_API_TOKEN_ACTION } })).toBe(before);

		const revoked = await issueToken(`${prefix}-race`, { revokedAt: new Date() });
		const refusal = { tokenId: revoked.id, name: "n", tokenPrefix: "p", tokenSuffix: "s", ownerId: owner, ownerUsername: owner, teamId: team, reason: "revoked" as const };
		const written = await Promise.all([1, 2, 3, 4].map(() => recordRefusedApiToken(refusal, "192.0.2.1")));
		expect(written.filter(Boolean)).toHaveLength(1);
		expect(await refusals(revoked.id)).toHaveLength(1);
	});
});
