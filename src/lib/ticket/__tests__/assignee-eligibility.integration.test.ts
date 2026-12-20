// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { sessionHasPermission } from "@/lib/auth/authorization";
import { loadApiTokenOwnerSession } from "@/lib/auth/owner-session";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { listUserNotifications } from "@/lib/notification/service";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getTicketDetail } from "../detail";
import { getTicketById, updateTicketStatus } from "../service";

vi.mock("@/lib/notification/publisher", () => ({ pushUnreadCount: vi.fn(), pushNotification: vi.fn() }));

/**
 * The accounts offered for a ticket, the accounts the write takes, and the accounts whose own live session opens
 * the ticket and finds the assignment notice are one set.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("ticket assignee eligibility (PostgreSQL)", () => {
	const prefix = `tkassign-${randomUUID().slice(0, 8)}`;
	const key = (name: string) => `${prefix}-${name}`;
	const teamA = key("team-a"), teamB = key("team-b"), ticketId = key("ticket");
	const names = ["root", "admin2", "admin-off", "cadmin", "agent", "files", "left", "other"] as const;
	const canOpen = ["admin2", "agent", "cadmin", "root"].map(key);
	const platformAdmin: TeamSession = { userId: key("root"), roles: ["admin"], currentTeamId: teamA };
	const customerAdmin: TeamSession = { userId: key("cadmin"), roles: [], permissions: ["ticket:read", "ticket:manage"], currentTeamId: teamA };
	let ready = false;

	beforeAll(async () => {
		assertDisposableTestDatabase();
		ready = true;
		const admin = await prisma.role.upsert({ where: { key: "admin" }, create: { key: "admin", name: "admin" }, update: {} });
		await prisma.team.createMany({ data: [teamA, teamB].map((id) => ({ id, slug: id, name: id })) });
		await prisma.identityTemplate.createMany({ data: [
			{ id: key("manager"), name: key("manager"), permissions: ["ticket:read", "ticket:manage"] },
			{ id: key("reader"), name: key("reader"), permissions: ["ticket:read"] },
			{ id: key("files"), name: key("files"), permissions: ["storage:read"] },
		] });
		const account = { passwordHash: "unused", status: "ACTIVE" as const, mustChangePassword: false };
		for (const name of ["root", "admin2", "admin-off"]) {
			await prisma.user.create({ data: { ...account, id: key(name), username: key(name), roles: { create: { roleId: admin.id } } } });
		}
		for (const [name, teamId, template] of [
			["cadmin", teamA, "manager"], ["agent", teamA, "reader"], ["files", teamA, "files"], ["left", teamA, "reader"], ["other", teamB, "reader"],
		] as const) {
			await prisma.user.create({ data: { ...account, id: key(name), username: key(name), teamMembership: { create: { teamId, identityTemplateId: key(template) } } } });
		}
		await prisma.user.updateMany({ where: { id: { in: ["admin-off", "left"].map(key) } }, data: { status: "DISABLED" } });
		await prisma.ticket.create({ data: { id: ticketId, teamId: teamA, createdBy: key("cadmin"), title: "Disk full", description: "d" } });
	});
	afterAll(async () => {
		if (!ready) return;
		await prisma.ticket.deleteMany({ where: { id: { startsWith: prefix } } });
		await prisma.user.deleteMany({ where: { id: { startsWith: prefix } } });
		await prisma.identityTemplate.deleteMany({ where: { id: { startsWith: prefix } } });
		await prisma.team.deleteMany({ where: { id: { startsWith: prefix } } });
		await prisma.$disconnect();
	});

	const assign = (assigneeId: string | null, session: TeamSession, id = ticketId) =>
		updateTicketStatus({ id, assigneeId, session, skipItsmFanOut: true });
	/** The choices among this suite's accounts: other suites add platform administrators to the same database. */
	const offered = async (session: TeamSession) => {
		const detail = await getTicketDetail(ticketId, session, { q: prefix });
		if (detail.kind !== "ready") throw new Error(`ticket detail was ${detail.kind}`);
		return detail.props.users.map((user) => user.id).sort();
	};

	it("offers and accepts exactly the accounts whose own session opens the ticket", async () => {
		expect(await offered(platformAdmin)).toEqual(canOpen);
		expect(await offered({ ...platformAdmin, currentTeamId: null })).toEqual(canOpen);
		for (const assigneeId of names.map(key)) {
			await prisma.ticket.update({ where: { id: ticketId }, data: { assigneeId: null } });
			if (!canOpen.includes(assigneeId)) {
				await expect(assign(assigneeId, platformAdmin)).rejects.toBeInstanceOf(ValidationError);
				expect((await prisma.ticket.findUniqueOrThrow({ where: { id: ticketId } })).assigneeId).toBeNull();
				expect(await prisma.notification.count({ where: { userId: assigneeId } })).toBe(0);
				continue;
			}
			await expect(assign(assigneeId, platformAdmin)).resolves.toMatchObject({ assigneeId });
			const live = await loadApiTokenOwnerSession(assigneeId);
			expect(live && sessionHasPermission(live, "ticket:read")).toBe(true);
			expect(await getTicketById(ticketId, live!)).toMatchObject({ id: ticketId, assigneeId });
			// Whoever assigns a ticket to themselves is not told about it.
			if (assigneeId !== platformAdmin.userId) {
				expect((await listUserNotifications(live!)).map((row) => row.actionUrl)).toContain(`/tickets/${ticketId}`);
			}
		}
	});

	it("lets a customer administrator choose among its own customer's readers only", async () => {
		await prisma.ticket.update({ where: { id: ticketId }, data: { assigneeId: null } });
		expect(await offered(customerAdmin)).toEqual(["agent", "cadmin"].map(key));
		for (const name of ["admin2", "other", "files", "left"]) {
			await expect(assign(key(name), customerAdmin)).rejects.toBeInstanceOf(ValidationError);
		}
		await expect(assign(key("agent"), customerAdmin)).resolves.toMatchObject({ assigneeId: key("agent") });
	});

	it("keeps a ticket readable and editable after its assignee was disabled", async () => {
		await prisma.ticket.update({ where: { id: ticketId }, data: { assigneeId: key("left") } });
		await expect(updateTicketStatus({ id: ticketId, priority: "HIGH", session: platformAdmin, skipItsmFanOut: true }))
			.resolves.toMatchObject({ priority: "HIGH", assigneeId: key("left") });
		expect(await getTicketDetail(ticketId, platformAdmin, { q: prefix })).toMatchObject({
			kind: "ready", props: { initial: { assignee: { id: key("left") } } },
		});
		expect(await offered(platformAdmin)).not.toContain(key("left"));
		await expect(assign(null, platformAdmin)).resolves.toMatchObject({ assigneeId: null });
	});

	it("gives a ticket without a customer to platform administrators only", async () => {
		const id = key("unowned");
		const allCustomers = { ...platformAdmin, currentTeamId: null };
		await prisma.ticket.create({ data: { id, createdBy: key("root"), title: "Legacy", description: "d" } });
		await expect(assign(key("agent"), allCustomers, id)).rejects.toBeInstanceOf(ValidationError);
		await expect(assign(key("admin2"), allCustomers, id)).resolves.toMatchObject({ assigneeId: key("admin2") });
	});
});
