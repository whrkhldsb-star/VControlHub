// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

import { listAuditLogs, prepareAuditExport, type AuditSessionScope } from "../service";

/**
 * A platform administrator's sign-ins, a failed sign-in and a password change carry no customer. The administrator
 * usually has one customer selected: those records must still reach them there, and nobody else.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("account-security records of no customer in a customer's view", () => {
	const prefix = `w6b-audit-${randomUUID()}`;
	const [teamA, teamB] = [`${prefix}-a`, `${prefix}-b`];
	// A window of its own, so rows other tests leave in the database do not count.
	const from = new Date("2026-03-03T03:00:00Z");
	const to = new Date("2026-03-03T03:10:00Z");
	const at = (minute: number) => new Date(from.getTime() + minute * 60_000);
	const rows = [
		{ id: `${prefix}-failed`, action: "auth.login_failed", teamId: null, minute: 1 },
		{ id: `${prefix}-password`, action: "auth.password_change", teamId: null, minute: 2 },
		{ id: `${prefix}-2fa`, action: "auth.2fa.enable", teamId: null, minute: 3 },
		{ id: `${prefix}-token`, action: "api_token.create", teamId: null, minute: 4 },
		// Platform work that is no account security stays out of a customer's view.
		{ id: `${prefix}-export`, action: "system.export.full", teamId: null, minute: 5 },
		{ id: `${prefix}-a`, action: "server.update", teamId: teamA, minute: 6 },
		{ id: `${prefix}-b`, action: "server.update", teamId: teamB, minute: 7 },
		{ id: `${prefix}-b-login`, action: "auth.login_password_ok", teamId: teamB, minute: 8 },
	];
	const accountSecurity = [`${prefix}-failed`, `${prefix}-password`, `${prefix}-2fa`, `${prefix}-token`];

	const admin = (currentTeamId: string | null): AuditSessionScope => ({ userId: `${prefix}-admin`, roles: ["admin"], currentTeamId });
	const customerAuditor: AuditSessionScope = { userId: `${prefix}-auditor`, roles: [], currentTeamId: teamA, permissions: ["audit:read", "server:read"] };

	async function visible(session: AuditSessionScope) {
		const page = await listAuditLogs({ session, from, to, pageSize: 100 });
		const exported = await prepareAuditExport({ session, from, to });
		const exportedIds: string[] = [];
		for await (const batch of exported.batches) exportedIds.push(...batch.map((entry) => entry.id));
		const ids = page.logs.map((entry) => entry.id);
		// The list, its count and its export agree.
		expect(page.total).toBe(ids.length);
		expect([...exportedIds].sort()).toEqual([...ids].sort());
		expect(exported.count).toBe(ids.length);
		return { ids: [...ids].sort(), logs: page.logs };
	}

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.createMany({ data: [{ id: teamA, slug: teamA, name: teamA }, { id: teamB, slug: teamB, name: teamB }] });
		await prisma.auditLog.createMany({ data: rows.map((row) => ({
			id: row.id, actorType: "SYSTEM" as const, action: row.action, teamId: row.teamId, detail: { ip: "192.0.2.7" }, createdAt: at(row.minute),
		})) });
	});

	afterAll(async () => {
		await prisma.auditLog.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
		await prisma.team.deleteMany({ where: { id: { in: [teamA, teamB] } } });
		await prisma.$disconnect();
	});

	it("[F9] shows a platform administrator with one customer selected that customer's records and the platform's account-security records", async () => {
		const { ids, logs } = await visible(admin(teamA));
		expect(ids).toEqual([...accountSecurity, `${prefix}-a`].sort());
		// Each platform record is recognisable as one: it names no customer.
		expect(logs.filter((entry) => entry.teamId === null).map((entry) => entry.id).sort()).toEqual([...accountSecurity].sort());
	});

	it("[F9] shows nobody else more than before", async () => {
		expect((await visible(customerAuditor)).ids).toEqual([`${prefix}-a`]);
		expect((await visible(admin(null))).ids).toEqual(rows.map((row) => row.id).sort());
	});
});
