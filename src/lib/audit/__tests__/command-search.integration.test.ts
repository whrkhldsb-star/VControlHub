// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { AUDIT_ELEVATED_SEVERITY, AUDIT_SEARCH_DEFAULT_DAYS } from "../filters";
import { getAuditStats, listAuditLogs, prepareAuditExport } from "../service";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("finding a submitted command in the audit log", () => {
	const team = randomUUID();
	const [requester, colleague] = [randomUUID(), randomUUID()];
	const marker = "cmdsearch" + randomUUID().slice(0, 8);
	const session = (userId: string, permissions: SessionPayload["permissions"]): SessionPayload => ({
		userId, username: userId, roles: [], permissions, currentTeamId: team, mustChangePassword: false,
	});
	const reviewer = session(colleague, ["audit:read", "command:read", "command:approve"]);
	const ownReader = session(requester, ["audit:read", "command:read"]);
	const otherReader = session(colleague, ["audit:read", "command:read"]);
	const auditor = session(colleague, ["audit:read"]);

	async function found(reader: SessionPayload, search: string, extra: { from?: Date; severity?: string; action?: string } = {}) {
		const list = await listAuditLogs({ session: reader, search, pageSize: 100, ...extra });
		const exported = await prepareAuditExport({ session: reader, search, ...extra });
		expect(exported.count).toBe(list.total);
		return list.logs.map((log) => String(log.detail.riskLevel ?? log.detail.name)).sort();
	}

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.create({ data: { id: team, name: team, slug: team } });
		await prisma.user.createMany({ data: [requester, colleague].map((id) => ({ id, username: id, passwordHash: "invalid", mustChangePassword: false })) });
		await prisma.auditLog.createMany({ data: [
			{ teamId: team, actorType: "USER", actorId: requester, action: "command.submit", severity: "WARNING", detail: {
				// The request itself is gone: its requester is the record's actor.
				commandRequestId: `gone-${marker}`, title: `nightly ${marker}`, riskLevel: "high",
				serverNames: [`web-${marker}`, `db-${marker}`], command: `rm -rf /srv/${marker}/cache`,
			} },
			{ teamId: team, actorType: "USER", actorId: requester, action: "command.submit", severity: "INFO", detail: {
				commandRequestId: `gone2-${marker}`, riskLevel: "low", serverNames: [`web-${marker}`], command: `uptime # ${marker}`,
			} },
			{ teamId: team, actorType: "USER", actorId: requester, action: "server.create", severity: "INFO", detail: { name: `${marker}-old` },
				createdAt: new Date(Date.now() - (AUDIT_SEARCH_DEFAULT_DAYS + 10) * 24 * 60 * 60 * 1000) },
		] });
	});

	afterAll(async () => {
		await prisma.auditLog.deleteMany({ where: { teamId: team } });
		await prisma.user.deleteMany({ where: { id: { in: [requester, colleague] } } });
		await prisma.team.deleteMany({ where: { id: team } });
		await prisma.$disconnect();
	});

	it("finds a record by its command's text and by any of its servers' names", async () => {
		expect(await found(reviewer, `rm -rf /srv/${marker}`)).toEqual(["high"]);
		expect(await found(reviewer, `db-${marker}`)).toEqual(["high"]);
		expect(await found(reviewer, `web-${marker}`)).toEqual(["high", "low"]);
		expect(await found(reviewer, `nightly ${marker}`)).toEqual(["high"]);
	});

	it("finds a command by its text only for a reader who may read it, by its servers for every reader of the record", async () => {
		expect(await found(ownReader, `rm -rf /srv/${marker}`)).toEqual(["high"]);
		expect(await found(otherReader, `rm -rf /srv/${marker}`)).toEqual([]);
		expect(await found(otherReader, `nightly ${marker}`)).toEqual([]);
		expect(await found(auditor, `rm -rf /srv/${marker}`)).toEqual([]);
		expect(await found(auditor, `db-${marker}`)).toEqual(["high"]);
	});

	it(`searches the last ${AUDIT_SEARCH_DEFAULT_DAYS} days unless a start is given`, async () => {
		expect(await found(reviewer, `${marker}-old`)).toEqual([]);
		expect(await found(reviewer, `${marker}-old`, { from: new Date(Date.now() - 365 * 24 * 60 * 60 * 1000) })).toEqual([`${marker}-old`]);
	});

	it("opens, under the high-risk quick link, exactly the submissions the overview counted", async () => {
		const counted = (await getAuditStats(auditor)).highRiskByAction["command.submit"];
		const opened = await listAuditLogs({ session: auditor, action: "command.submit", severity: AUDIT_ELEVATED_SEVERITY });
		expect(opened.total).toBe(counted);
		expect(opened.logs.map((log) => log.detail.riskLevel)).toEqual(["high"]);
	});
});
