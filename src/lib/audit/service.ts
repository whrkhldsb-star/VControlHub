import { projectPlaybookAuditEntry } from "@/lib/playbook/legacy-messages";
import { AuditSeverity, ActorType, Prisma } from "@prisma/client";

import type { SessionPayload } from "@/lib/auth/session";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { paginationOffset } from "@/lib/http/parse-search-params";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { stripNulDeep } from "@/lib/text/strip-nul";
import { redactHiddenCommandTitles } from "./command-title";

const ACTOR_TYPE_VALUES = new Set<ActorType>(["USER", "ASSISTANT", "SYSTEM"]);
const logger = createLogger("audit");

function normalizeActorTypeSearch(search: string): ActorType | null {
	const normalized = search.trim().toUpperCase();
	return ACTOR_TYPE_VALUES.has(normalized as ActorType) ? (normalized as ActorType) : null;
}

// Prisma 7 Json type compatibility — must be JSON-serializable values only
type PrismaJsonValue = string | number | boolean | null | { [key: string]: PrismaJsonValue } | PrismaJsonValue[];

type SessionScope = Pick<SessionPayload, "userId" | "roles" | "currentTeamId" | "permissions">;

type WriteAuditLogInput = {
	actorType: ActorType;
	actorId?: string;
	action: string;
	severity?: AuditSeverity;
	detail: Record<string, PrismaJsonValue>;
	/** Optional team stamp for multi-tenant isolation (TR-030). */
	teamId?: string | null;
};

/**
 * Write an audit log entry. Fire-and-forget by design — callers should catch
 * failures so audit writes do not block the main operation.
 */
export async function writeAuditLog(input: WriteAuditLogInput, db: Prisma.TransactionClient = prisma): Promise<void> {
	await db.auditLog.create({
		data: {
			actorType: input.actorType,
			actorId: input.actorId,
			action: input.action,
			severity: input.severity ?? "INFO",
			// Details carry user-typed text (a failed login's account name): jsonb cannot hold U+0000.
			detail: stripNulDeep(input.detail) as Prisma.InputJsonValue,
			...(input.teamId !== undefined ? { teamId: input.teamId } : {}),
		},
	});
}

type ListAuditLogsInput = {
	page?: number;
	pageSize?: number;
	action?: string;
	severity?: string;
	actorId?: string;
	search?: string;
	/** Sort column: time (default), actor name, or action type. */
	sort?: "time" | "actor" | "action";
	direction?: "asc" | "desc";
	/** When provided, list is filtered with teamWhere (admin sees all). */
	session?: SessionScope | null;
};

export type AuditLogEntry = {
	id: string;
	actorType: string;
	actorId: string | null;
	action: string;
	severity: string;
	detail: Record<string, PrismaJsonValue>;
	createdAt: Date;
	actor: { username: string; displayName: string | null } | null;
};

export type AuditLogListResult = {
	logs: AuditLogEntry[];
	total: number;
	page: number;
	pageSize: number;
	totalPages: number;
};

const COMMAND_EXECUTION = "command.execute";
function actionWhere(action: string): Prisma.AuditLogWhereInput {
	return action === COMMAND_EXECUTION
		? { OR: [{ action }, { action: { startsWith: COMMAND_EXECUTION + "." } }] }
		: { action };
}

/**
 * Build Prisma where for audit list/export/stats.
 * Customer filter is AND-composed so it never overwrites search `OR` clauses.
 *
 * `teamWhere` scopes a customer account to its own rows and an administrator
 * to the selected customer, or to every row in "all customers" mode. Rows with
 * `teamId: null` are platform-level — pre-login events that have no customer
 * to attribute them to (`auth.login_rate_limited`, `auth.account_locked`,
 * `auth.login_failed`) and account-level password events — and only that mode
 * reaches them. Every write that *does* have a customer in hand must pass its
 * `teamId`; otherwise customer-authored content (command titles and execution
 * summaries, playbook names, storage paths, file names, breaching server ids)
 * would be hidden from that customer's own `audit:read` holders.
 */
function buildAuditWhere(input: {
	action?: string;
	severity?: string;
	actorId?: string;
	search?: string;
	session?: SessionScope | null;
	extra?: Record<string, unknown>;
}): Record<string, unknown> {
	const clauses: Record<string, unknown>[] = [];
	if (input.session) {
		const scope = teamWhere(input.session);
		if (Object.keys(scope).length > 0) {
			clauses.push(scope);
		}
	}
	if (input.action) clauses.push(actionWhere(input.action));
	if (input.severity) clauses.push({ severity: input.severity });
	if (input.actorId) clauses.push({ actorId: input.actorId });
	if (input.search) {
		const literal = escapeLikeLiteral(input.search);
		const searchClauses: Record<string, unknown>[] = [
			{ action: { contains: literal, mode: "insensitive" } },
			{
				actor: {
					is: {
						OR: [
							{ username: { contains: literal, mode: "insensitive" } },
							{ displayName: { contains: literal, mode: "insensitive" } },
						],
					},
				},
			},
		];
		const actorType = normalizeActorTypeSearch(input.search);
		if (actorType) {
			searchClauses.push({ actorType });
		}
		clauses.push({ OR: searchClauses });
	}
	if (input.extra && Object.keys(input.extra).length > 0) {
		clauses.push(input.extra);
	}
	if (clauses.length === 0) return {};
	if (clauses.length === 1) return clauses[0]!;
	return { AND: clauses };
}

/**
 * Sort mapping for the audit list. Relation sorts (actor) need the nested
 * orderBy form. Entries written in one burst share a createdAt, so the id
 * ends every order: without it, page boundaries among equal timestamps were
 * resolved differently per query and entries were repeated or skipped.
 */
function auditOrderBy(
	sort: ListAuditLogsInput["sort"],
	direction: ListAuditLogsInput["direction"],
): Prisma.AuditLogOrderByWithRelationInput[] {
	const dir = direction === "asc" ? "asc" : "desc";
	if (sort === "actor") return [{ actor: { username: dir } }, { createdAt: "desc" }, { id: "desc" }];
	if (sort === "action") return [{ action: dir }, { createdAt: "desc" }, { id: "desc" }];
	return [{ createdAt: dir }, { id: dir }];
}

export async function listAuditLogs(
	input: ListAuditLogsInput = {},
): Promise<AuditLogListResult> {
	const page = Math.max(1, input.page ?? 1);
	const pageSize = Math.min(100, Math.max(1, input.pageSize ?? 50));
	const where = buildAuditWhere(input);

	const [logs, total] = await Promise.all([
		prisma.auditLog.findMany({
			where,
			include: {
				actor: { select: { username: true, displayName: true } },
			},
			orderBy: auditOrderBy(input.sort, input.direction),
			skip: paginationOffset(page, pageSize),
			take: pageSize,
		}),
		prisma.auditLog.count({ where }),
	]);

	const entries = logs.map(projectPlaybookAuditEntry) as unknown as AuditLogEntry[];
	return {
		// A title copied from a command the reader may not see is withheld (command-title).
		logs: input.session ? await redactHiddenCommandTitles(entries, input.session) : entries,
		total,
		page,
		pageSize,
		totalPages: Math.ceil(total / pageSize),
	};
}

export const AUDIT_EXPORT_MAX_ROWS = 50_000;
const EXPORT_ORDER = [{ createdAt: "desc" }, { id: "desc" }] satisfies Prisma.AuditLogOrderByWithRelationInput[];
type ExportKey = { createdAt: Date; id: string };

/** Materialize bounded pages on one snapshot, then release the connection before streaming. */
export async function prepareAuditExport(input: Omit<ListAuditLogsInput, "page" | "pageSize">, signal?: AbortSignal) {
	const where = buildAuditWhere(input);
	const { pages, truncated } = await prisma.$transaction(async (tx) => {
		const pages: AuditLogEntry[][] = [];
		let cursor: ExportKey | undefined;
		let count = 0;
		for (;;) {
			signal?.throwIfAborted();
			const remaining = AUDIT_EXPORT_MAX_ROWS - count;
			const take = Math.min(1_000, remaining + 1);
			const rows = await tx.auditLog.findMany({
				where: cursor ? { AND: [where, { OR: [
					{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } },
				] }] } : where,
				include: { actor: { select: { username: true, displayName: true } } },
				orderBy: EXPORT_ORDER, take,
			});
			const projected = rows.map(projectPlaybookAuditEntry) as unknown as AuditLogEntry[];
			// Same rule as the list: no command-derived title the reader may not see.
			const page = input.session ? await redactHiddenCommandTitles(projected, input.session, tx) : projected;
			if (page.length > remaining) {
				if (remaining > 0) pages.push(page.slice(0, remaining));
				return { pages, truncated: true };
			}
			if (page.length) pages.push(page);
			if (page.length < take) return { pages, truncated: false };
			count += page.length;
			cursor = page.at(-1);
		}
	}, { isolationLevel: "RepeatableRead", timeout: 60_000 });
	async function* batches() {
		yield* pages;
	}
	return { batches: batches(), truncated };
}

/** Actions the audit overview counts as high-risk. */
export const HIGH_RISK_AUDIT_ACTIONS = [COMMAND_EXECUTION, "storage.file_delete", "server.delete", "user.permission_update", "identity_template.update", "team.member.set", "docker.container.restart", "docker.container.remove", "docker.container.stop", "api_token.create"] as const;

export async function getAuditStats(
	session?: SessionScope | null,
): Promise<{
	bySeverity: Record<string, number>;
	byAction: Record<string, number>;
	/** Every high-risk action's count: byAction holds the top 20 only. */
	highRiskByAction: Record<string, number>;
	recentCount: number;
	total: number;
}> {
	const baseWhere = buildAuditWhere({ session });
	// Three groupBys and two counts over the whole retention window per page view
	// (A8-05): one answer serves a scope for a minute.
	const cacheKey = JSON.stringify(baseWhere);
	const cached = auditStatsCache.get(cacheKey);
	if (cached && Date.now() - cached.at < AUDIT_STATS_CACHE_MS) return cached.value;
	const value = await computeAuditStats(baseWhere, session);
	if (auditStatsCache.size >= 100) auditStatsCache.delete(auditStatsCache.keys().next().value!);
	auditStatsCache.set(cacheKey, { at: Date.now(), value });
	return value;
}

const AUDIT_STATS_CACHE_MS = 60_000;
const auditStatsCache = new Map<string, { at: number; value: Awaited<ReturnType<typeof getAuditStats>> }>();

async function computeAuditStats(baseWhere: Record<string, unknown>, session?: SessionScope | null): Promise<Awaited<ReturnType<typeof getAuditStats>>> {
	const recentWhere = buildAuditWhere({
		session,
		extra: { createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
	});

	const [total, recentCount, severityGroups, actionGroups, highRiskGroups] = await Promise.all([
		prisma.auditLog.count({ where: baseWhere }),
		prisma.auditLog.count({ where: recentWhere }),
		// Group by severity (team-scoped)
		prisma.auditLog.groupBy({
			by: ["severity"],
			where: baseWhere,
			_count: true,
		}),
		// Group by action (top 20, team-scoped)
		prisma.auditLog.groupBy({
			by: ["action"],
			where: baseWhere,
			_count: true,
			orderBy: { _count: { action: "desc" } },
			take: 20,
		}),
		prisma.auditLog.groupBy({
			by: ["action"],
			where: { AND: [baseWhere, { OR: HIGH_RISK_AUDIT_ACTIONS.map(actionWhere) }] },
			_count: true,
		}),
	]);

	const highRiskByAction: Record<string, number> = {};
	for (const group of highRiskGroups) {
		const family = group.action.startsWith(COMMAND_EXECUTION + ".") ? COMMAND_EXECUTION : group.action;
		highRiskByAction[family] = (highRiskByAction[family] ?? 0) + group._count;
	}
	return {
		bySeverity: Object.fromEntries(severityGroups.map((g) => [g.severity, g._count])),
		byAction: Object.fromEntries(actionGroups.map((g) => [g.action, g._count])),
		highRiskByAction,
		recentCount,
		total,
	};
}

export function accountSecurityAuditTeam(session: Pick<SessionPayload, "roles" | "currentTeamId">) {
	return session.roles?.includes("admin") ? null : session.currentTeamId;
}

/** Convenience: persist a USER audit record before the caller completes. */
export async function auditUserAction(
	actorId: string,
	action: string,
	detail: Record<string, PrismaJsonValue>,
	severity: AuditSeverity = "INFO",
	teamId?: string | null,
): Promise<void> {
	try {
		await writeAuditLog({ actorType: "USER", actorId, action, severity, detail, teamId });
	} catch (err) {
		logger.error("audit write failed", err, { action, actorId });
	}
}

/** Convenience: persist a SYSTEM audit record before the caller completes. */
export async function auditSystemAction(
	action: string,
	detail: Record<string, PrismaJsonValue>,
	severity: AuditSeverity = "INFO",
	teamId?: string | null,
): Promise<void> {
	try {
		await writeAuditLog({ actorType: "SYSTEM", action, severity, detail, teamId });
	} catch (err) {
		logger.error("audit write failed", err, { action });
	}
}
