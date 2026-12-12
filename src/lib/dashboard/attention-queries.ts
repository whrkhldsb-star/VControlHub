import { manualRunKeyPrefix, manualRunPrefix } from "@/lib/command/approval-identity";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, isGlobalTeamManager, rawActiveCustomerScope, rawServerScope, seesAllCustomers, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { resolveTaskDrive } from "@/lib/downloads/destination";
import { readableDownloadTargets } from "./download-summary";
import { canViewerReadCommandBody, isCommandDerivedTitle } from "@/lib/audit/command-title";
import { resolveCommandBodyOwners } from "@/lib/command/visibility";
import { syncVisibility, visibleSyncPaths } from "@/lib/sync/service-crud";
import { maySelfReviewCommands } from "@/lib/command/review-scope";
import { inferCommandOrigin } from "@/lib/command/approval-policy";
import { getApprovalPolicySettings } from "@/lib/command/approval-policy-settings";
import { FAILED_TASK_WINDOW_MS } from "./attention";

export async function openIncidentSummary(session: TeamSession) {
	const teamId = session.currentTeamId;
	if (!teamId && !seesAllCustomers(session)) return { count: 0, latest: undefined };
	// What the check counts is what the account can act on. A customer also sees the incidents a platform
	// rule raised on its servers, but only the platform may acknowledge those (acknowledgeAlertIncident):
	// counted here they were a red "needs attention" that no button on the alerts page could clear.
	const platformRule = isGlobalTeamManager(session) ? Prisma.sql` OR r."teamId" IS NULL` : Prisma.empty;
	const scope = teamId ? Prisma.sql`AND (
		(i."serverId" IS NULL AND r."teamId" = ${teamId}) OR
		((r."teamId" = ${teamId}${platformRule}) AND EXISTS (
			SELECT 1 FROM servers s WHERE s.id = i."serverId" AND (${rawServerScope(session, "canRead")})
		))
	)` : Prisma.empty;
	const [latest] = await prisma.$queryRaw<{ count: number; title: string; metric: string; serverName: string }[]>`
		SELECT count(*) OVER ()::int AS count, i.title, i.metric, i."serverName"
		FROM alert_incidents i LEFT JOIN alert_rules r ON r.id = i."ruleId"
		WHERE i.status = 'OPEN' ${scope}
		AND NOT EXISTS (SELECT 1 FROM teams owner WHERE owner.id = r."teamId" AND owner."deletedAt" IS NOT NULL)
		AND (i."serverId" IS NULL OR EXISTS (SELECT 1 FROM servers s WHERE s.id = i."serverId" AND (${rawServerScope(session, "canRead")})))
		ORDER BY i."createdAt" DESC, i.id LIMIT 1
	`;
	return { count: latest?.count ?? 0, latest };
}

/** The task centre's six sources and owner scope. A deployment follows its linked command's outcome. */
export async function failedTaskSummary(session: TeamSession, now: Date) {
	const customer = Prisma.sql`AND ${rawActiveCustomerScope(session, Prisma.sql`t."teamId"`)}`;
	const teamTasks = sessionHasPermission(session, "team:manage");
	const owner = teamTasks ? Prisma.empty : Prisma.sql`AND t."createdBy" = ${session.userId}`;
	const requester = teamTasks ? Prisma.empty : Prisma.sql`AND t."requesterId" = ${session.userId}`;
	const since = new Date(now.getTime() - FAILED_TASK_WINDOW_MS);
	const canReadStorage = sessionHasPermission(session, "storage:read");
	const canReadDeployments = sessionHasPermission(session, "deploy:read");
	// Task Center folds deployment commands. Rollback attempts have no separate task.
	const standaloneCommand = canReadDeployments
		? Prisma.sql`AND NOT EXISTS (SELECT FROM deployment_runs d WHERE d."commandRequestId" = t.id)`
		: Prisma.empty;
	const failedBackup = Prisma.sql`t.status IN ('FAILED','REJECTED','EXPIRED','ERROR')`;
	const [latest] = await prisma.$queryRaw<{ id: string; count: number; source: string; title: string; taskType: string | null; updatedAt: Date }[]>`
		WITH visible_backups AS (
			SELECT t.id, t."jobId", t.type, t."updatedAt", ${failedBackup} AS failed
			FROM backup_records t WHERE ${sessionHasPermission(session, "backup:read")} ${customer} ${owner}
		), scoped_downloads AS (
			SELECT t."jobId" FROM download_tasks t JOIN servers s ON s.id = t."serverId"
			WHERE ${canReadStorage} AND t."jobId" IS NOT NULL ${customer} ${owner} AND (${rawServerScope(session, "canRead")})
		), failures AS (
			SELECT t.id, t."updatedAt", 'job' AS source, t.title, t.type AS "taskType"
			FROM jobs t WHERE t.status = 'FAILED' ${customer} ${owner}
			AND (t.type <> 'backup.create' OR NOT EXISTS (
				SELECT FROM visible_backups b WHERE b."jobId" = t.id AND (NOT b.failed OR b."updatedAt" BETWEEN ${since} AND ${now})
			))
			AND (t.type <> 'download.execute' OR NOT EXISTS (SELECT FROM scoped_downloads d WHERE d."jobId" = t.id))
			UNION ALL
			SELECT t.id, t."updatedAt", CASE WHEN s.id IS NULL THEN 'command' ELSE 'scheduled' END, coalesce(s.name,''), NULL
			FROM command_requests t LEFT JOIN scheduled_task_runs run ON run."commandRequestId" = t.id
			LEFT JOIN scheduled_tasks s ON s.id = run."scheduledTaskId"
			WHERE ${sessionHasPermission(session, "command:read")} AND t.status IN ('FAILED','REJECTED') ${customer} ${requester} ${standaloneCommand}
			UNION ALL
			SELECT t.id, t."updatedAt", 'backup', t.type::text || ' backup', t.type::text
			FROM visible_backups t WHERE t.failed
			UNION ALL
			SELECT t.id, coalesce(c."updatedAt",t."updatedAt"), 'deployment', tpl.name, NULL
			FROM deployment_runs t JOIN command_templates tpl ON tpl.id = t."templateId"
			LEFT JOIN command_requests c ON c.id = t."commandRequestId"
			WHERE ${canReadDeployments} AND coalesce(c.status::text,t.status) IN ('FAILED','REJECTED','EXPIRED','ERROR') ${customer} ${owner}
		)
		SELECT count(*) OVER ()::int AS count, id, source, title, "taskType", "updatedAt"
		FROM failures WHERE "updatedAt" BETWEEN ${since} AND ${now}
		ORDER BY "updatedAt" DESC, source, id LIMIT 1
	`;
	let count = latest?.count ?? 0;
	let newest = latest;
	if (canReadStorage) {
		const ownerScope = { ...activeCustomerTeamWhere(session), ...(!teamTasks && { createdBy: session.userId }) };
		const scope = { ...ownerScope, updatedAt: { gte: since, lte: now } };
		const failedExecutor = { ...scope, type: "download.execute", status: "FAILED" as const };
		const drive = { select: { id: true, basePath: true } } as const;
		const observe = (id: string, updatedAt: Date, source: string, title: string, taskType: string | null = null) => {
			count++;
			if (!newest || updatedAt > newest.updatedAt || (updatedAt.getTime() === newest.updatedAt.getTime() &&
				(source < newest.source || (source === newest.source && id < newest.id)))) {
				newest = { id, updatedAt, source, title, taskType, count: 1 };
			}
		};
		for (let after: string | undefined; ;) {
			const rows = await prisma.downloadTask.findMany({
				where: { ...ownerScope, server: serverTeamWhere(session), ...(after && { id: { gt: after } }),
					OR: [{ status: "FAILED", updatedAt: scope.updatedAt }, { job: { is: failedExecutor } }] },
				select: { id: true, status: true, updatedAt: true, fileName: true, targetPath: true, agentStorageNodeId: true, directStorageNodeId: true,
					job: { where: failedExecutor, select: { id: true, title: true, updatedAt: true, type: true } },
					server: { select: { storageNode: drive, agentFileShares: { select: { node: drive } } } } },
				take: 100, orderBy: { id: "asc" },
			});
			const allowed = await readableDownloadTargets({ ...session, username: "", mustChangePassword: false }, rows.map(row => resolveTaskDrive(row)));
			// The SQL pass deferred these pairs until the directory grant was known.
			// A private detail cannot suppress its independently visible failed job.
			rows.forEach((row, index) => {
				if (allowed[index] && row.status !== "FAILED") return;
				if (allowed[index] && row.updatedAt >= since && row.updatedAt <= now) {
					observe(row.id, row.updatedAt, "download", row.fileName || row.id);
				} else if (row.job) {
					observe(row.job.id, row.job.updatedAt, "job", row.job.title, row.job.type);
				}
			});
			if (rows.length < 100) break;
			after = rows.at(-1)!.id;
		}
		for (let after: string | undefined; ;) {
			const rows = await prisma.syncJob.findMany({ where: { AND: [scope, syncVisibility(session)], status: "ERROR", ...(after && { id: { gt: after } }) },
				select: { id: true, updatedAt: true, name: true, sourceServerId: true, targetServerId: true, sourcePath: true, targetPath: true },
				take: 100, orderBy: { id: "asc" } });
			for (const row of rows.filter(await visibleSyncPaths(rows, session))) observe(row.id, row.updatedAt, "sync", row.name);
			if (rows.length < 100) break;
			after = rows.at(-1)!.id;
		}
	}
	if (newest?.source === "command") {
		const row = await prisma.commandRequest.findFirst({ where: { id: newest.id, ...activeCustomerTeamWhere(session) }, select: commandTitleSelect });
		newest.title = row ? await visibleCommandTitle(row, session) : "";
	}
	return { count, latest: newest };
}

const commandTitleSelect = { id: true, requesterId: true, title: true, command: true, origin: true, idempotencyKey: true } as const;
async function visibleCommandTitle(row: Prisma.CommandRequestGetPayload<{ select: typeof commandTitleSelect }>, session: TeamSession) {
	if (!isCommandDerivedTitle(row.title, row.command)) return row.title;
	return canViewerReadCommandBody(session, (await resolveCommandBodyOwners([row])).get(row.id)) ? row.title : "";
}

export async function dashboardCommands(session: TeamSession) {
	const scope = activeCustomerTeamWhere(session);
	const policies = await getApprovalPolicySettings();
	const pending = { ...scope, status: "PENDING_APPROVAL" as const };
	const review: Prisma.CommandRequestWhereInput = maySelfReviewCommands(session, policies.commandSelfReview) ? pending : {
		AND: [
			pending,
			{ requesterId: { not: session.userId } },
			{ OR: [{ idempotencyKey: null }, { NOT: { idempotencyKey: { startsWith: escapeLikeLiteral(manualRunPrefix(session.userId)) } } }] },
			// Older manual requests have no recorded initiator. Only team managers can review them.
			{ OR: [{ scheduledTaskRuns: { none: { manual: true } } }, { idempotencyKey: { startsWith: manualRunKeyPrefix } }] },
		],
	};
	const canReadServers = sessionHasPermission(session, "server:read");
	const orderBy = [{ createdAt: "desc" }, { id: "desc" }] satisfies Prisma.CommandRequestOrderByWithRelationInput[];
	return prisma.$transaction(async tx => {
		const pendingApprovals = await tx.commandRequest.count({ where: pending });
		const reviewCount = await tx.commandRequest.count({ where: review });
		const latest = await tx.commandRequest.findFirst({ where: review, orderBy, select: commandTitleSelect });
		const rows = await tx.commandRequest.findMany({ where: scope, orderBy, take: 5,
			select: { id: true, title: true, command: true, status: true, requesterId: true, teamId: true,
				initiatedByType: true, origin: true, idempotencyKey: true, requester: { select: { id: true, username: true, displayName: true } } } });
		const teams = Map.groupBy(rows, row => row.teamId);
		const counts = canReadServers && rows.length ? await tx.commandTarget.groupBy({
			by: ["commandRequestId"], _count: { _all: true }, where: {
				OR: [...teams].map(([teamId, members]) => ({
					commandRequestId: { in: members.map(row => row.id) }, server: { AND: [serverTeamWhere(session), { teamId }] },
				})),
			},
		}) : [];
		const byRequest = new Map(counts.map(row => [row.commandRequestId, row._count._all]));
		const requests = rows.map(row => {
			const origin = inferCommandOrigin(row);
			return {
				...row,
				origin,
				isAssistantInitiated: origin === "AI_CHAT" || origin === "AI_AUTOMATION",
				targetCount: byRequest.get(row.id) ?? 0,
			};
		});
		return { requests, pendingApprovals, review: { count: reviewCount, latest: latest ? await visibleCommandTitle(latest, session) : null } };
	}, { isolationLevel: "RepeatableRead" });
}
