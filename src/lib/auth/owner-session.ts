import type { Prisma } from "@prisma/client";
import { DEFAULT_ROLE_PERMISSIONS, getPermissionsFromRoles, type RoleKey } from "./rbac";
import { resolveSessionPermissions } from "./identity-templates";
import type { SessionPayload } from "./session";
import { prisma } from "@/lib/db";

export async function loadApiTokenOwnerSession(
	userId: string,
	boundTeamId?: string,
	db: Pick<Prisma.TransactionClient, "user" | "team"> = prisma,
): Promise<SessionPayload | null> {
	const user = await db.user.findUnique({
		where: { id: userId },
		select: {
			id: true,
			username: true,
			status: true,
			mustChangePassword: true,
			currentTeamId: true,
			teamMembership: {
				select: { teamId: true, team: { select: { deletedAt: true } }, identityTemplate: { select: { permissions: true } } },
			},
			roles: { select: { role: { select: { key: true } } } },
		},
	});
	if (!user || user.status === "DISABLED" || user.mustChangePassword) {
		return null;
	}
	const assignedRoleKeys = user.roles.map((entry) => entry.role.key);
	const roles = assignedRoleKeys.filter(
		(key): key is RoleKey => key in DEFAULT_ROLE_PERMISSIONS,
	);
	const accountPermissions = getPermissionsFromRoles(roles);
	const isAdmin = roles.includes("admin");
	const membership = user.teamMembership && !user.teamMembership.team.deletedAt ? user.teamMembership : null;
	// Bearer/WebDAV credentials carry an immutable customer. Removing the owner
	// from it, or deleting the customer, invalidates the credential at once.
	let currentTeamId: string | null;
	if (isAdmin) {
		const teamId = boundTeamId ?? user.currentTeamId;
		const team = teamId ? await db.team.findUnique({ where: { id: teamId }, select: { deletedAt: true } }) : null;
		currentTeamId = team && !team.deletedAt ? teamId : null;
	} else {
		currentTeamId = membership && (!boundTeamId || membership.teamId === boundTeamId) ? membership.teamId : null;
	}
	if (boundTeamId && currentTeamId !== boundTeamId) return null;
	const permissions = resolveSessionPermissions({
		roles,
		accountPermissions,
		identityPermissions: !isAdmin && membership ? membership.identityTemplate.permissions : null,
	});
	return {
		userId: user.id,
		username: user.username,
		roles,
		permissions,
		mustChangePassword: false,
		currentTeamId,
	};
}

/**
 * The session background work runs with: its creator's, in the job's
 * customer. For an administrator that is the customer the job belongs to, not
 * the one their console has selected now (switching it, even in another
 * browser, must not change what a queued or scheduled job may reach); a job
 * without a customer runs across all customers. Null once the creator may no
 * longer act there.
 */
export async function loadJobOwnerSession(
	userId: string,
	teamId: string | null | undefined,
	db: Pick<Prisma.TransactionClient, "user" | "team"> = prisma,
): Promise<SessionPayload | null> {
	if (teamId) return loadApiTokenOwnerSession(userId, teamId, db);
	const account = await loadApiTokenOwnerSession(userId, undefined, db);
	if (account?.roles.includes("admin")) return { ...account, currentTeamId: null };
	return teamId === undefined ? account : null;
}
