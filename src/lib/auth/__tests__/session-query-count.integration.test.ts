// @vitest-environment node
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { createSessionToken, revokeSessionToken, verifySessionToken } from "../session";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("live session projection (PostgreSQL driver)", () => {
	const prefix = `session-${randomUUID()}`, team = prefix + "-team", admin = prefix + "-admin", customer = prefix + "-customer";
	let selected: string, all: string, member: string;
	let ready = false;
	const mint = (userId: string, currentTeamId: string | null) => createSessionToken({ userId, username: userId, roles: [], mustChangePassword: false, currentTeamId });
	beforeAll(async () => {
		const url = new URL(process.env.DATABASE_URL!);
		if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/audit|test|_ci/.test(url.pathname)) throw new Error("Requires a dedicated loopback test DB");
		ready = true;
		const role = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "admin" }, update: {} });
		await prisma.team.create({ data: { id: team, slug: team, name: team } });
		await prisma.identityTemplate.create({ data: { id: prefix, name: prefix, permissions: ["server:read"] } });
		await prisma.user.create({ data: { id: admin, username: admin, passwordHash: "original", roles: { create: { roleId: role.id } } } });
		await prisma.user.create({ data: { id: customer, username: customer, passwordHash: "original", teamMembership: { create: { identityTemplateId: prefix, teamId: team } } } });
		[selected, all, member] = await Promise.all([mint(admin, team), mint(admin, null), mint(customer, null)]);
	});
	afterAll(async () => {
		if (!ready) return;
		await prisma.revokedSession.deleteMany({ where: { userId: { in: [admin, customer] } } });
		await prisma.user.deleteMany({ where: { id: { in: [admin, customer] } } });
		await prisma.identityTemplate.deleteMany({ where: { id: prefix } });
		await prisma.team.deleteMany({ where: { id: team } });
		await prisma.$disconnect();
	});

	it("uses at most three actual driver SELECTs for a selected admin, all-customer admin, and customer", async () => {
		// Count pg.Client calls, not Prisma promises or SELECT tokens inside a subquery.
		const queries = vi.spyOn(pg.Client.prototype, "query");
		try {
			for (const [token, expected] of [[selected, team], [all, null], [member, team]] as const) {
				queries.mockClear();
				expect((await verifySessionToken(token)).currentTeamId).toBe(expected);
				const selects = queries.mock.calls.filter(([arg]) => /^\s*SELECT\b/i.test(typeof arg === "string" ? arg : (arg as { text?: string }).text ?? ""));
				expect(selects.length).toBeGreaterThan(0);
				expect(selects.length).toBeLessThanOrEqual(3);
			}
		} finally { queries.mockRestore(); }
	});

	it("reflects the next committed change to every source of session authority", async () => {
		expect((await verifySessionToken(member)).permissions).toContain("server:read");
		await prisma.identityTemplate.update({ where: { id: prefix }, data: { permissions: ["storage:read"] } });
		const changed = await verifySessionToken(member);
		expect(changed.permissions).toContain("storage:read");
		expect(changed.permissions).not.toContain("server:read");
		await prisma.team.update({ where: { id: team }, data: { deletedAt: new Date() } });
		for (const token of [selected, member]) expect((await verifySessionToken(token)).currentTeamId).toBeNull();
		await prisma.team.update({ where: { id: team }, data: { deletedAt: null } });
		const signedOut = await mint(admin, team);
		await revokeSessionToken(signedOut, admin);
		const outcomes = await Promise.allSettled(Array.from({ length: 80 }, (_, i) => verifySessionToken([all, member, signedOut, selected][i % 4]!)));
		for (const [index, result] of outcomes.entries()) {
			if (index % 4 === 2) expect(result).toMatchObject({ status: "rejected", reason: { code: "AUTH_REQUIRED" } });
			else expect(result).toMatchObject({ status: "fulfilled", value: { userId: index % 4 === 1 ? customer : admin, currentTeamId: index % 4 === 0 ? null : team } });
		}
		await prisma.teamMember.delete({ where: { userId: customer } });
		expect(await verifySessionToken(member)).toMatchObject({ currentTeamId: null, permissions: ["user:read"] });
		await revokeSessionToken(selected, admin);
		await expect(verifySessionToken(selected)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
		expect((await verifySessionToken(all)).roles).toContain("admin");
		await prisma.userRole.deleteMany({ where: { userId: admin } });
		expect((await verifySessionToken(all)).roles).not.toContain("admin");
		await prisma.user.update({ where: { id: customer }, data: { passwordHash: "changed" } });
		await expect(verifySessionToken(member)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
		await prisma.user.update({ where: { id: admin }, data: { sessionEpoch: { increment: 1 } } });
		await expect(verifySessionToken(all)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
	});
});
