import { JobStatus } from "@prisma/client";
import { activeCustomerTeamWhere, isGlobalTeamManager, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { isRecord } from "@/lib/type-guards";

export const QUICK_SERVICE_JOB_TYPE = "quick_service.lifecycle";

/** Where one queued lifecycle job stands, as the Quick Services page polls it. */
export type QuickServiceJobState = {
	id: string;
	status: "pending" | "running" | "completed" | "failed" | "cancelled";
	action: string | null;
	slug: string | null;
	/** Why it failed: only for the job's own requester or a platform administrator, never for anyone else. */
	error: string | null;
};

const QUICK_SERVICE_JOB_STATUS: Record<JobStatus, QuickServiceJobState["status"]> = {
	PENDING: "pending",
	RUNNING: "running",
	COMPLETED: "completed",
	FAILED: "failed",
	CANCELLED: "cancelled",
};
/** Limit each database query, since an omitted id means the viewer lost access. */
export const QUICK_SERVICE_JOB_STATE_LIMIT = 20;
const QUICK_SERVICE_JOB_ERROR_CHARS = 1_000;

export async function readQuickServiceJobStates(
	jobIds: readonly string[],
	session: TeamSession,
): Promise<QuickServiceJobState[]> {
	const admin = isGlobalTeamManager(session);
	const customer = activeCustomerTeamWhere(session);
	// A platform administrator can follow hub-host jobs while viewing a customer.
	const scope = admin && session.currentTeamId ? { OR: [customer, { teamId: null }] } : customer;
	const ids = [...new Set(jobIds.filter(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id)))];
	const states: QuickServiceJobState[] = [];
	for (let offset = 0; offset < ids.length; offset += QUICK_SERVICE_JOB_STATE_LIMIT) {
		const batch = ids.slice(offset, offset + QUICK_SERVICE_JOB_STATE_LIMIT);
		const rows = await prisma.job.findMany({
			where: { AND: [{ id: { in: batch }, type: QUICK_SERVICE_JOB_TYPE }, scope] },
			select: { id: true, status: true, payload: true, errorMessage: true, createdBy: true },
			take: batch.length,
		});
		// A deduplicated job can belong to a teammate. Only follow it on a server
		// the viewer can still access, and never widen the job's customer scope.
		const sharedTargets = rows.flatMap(row => {
			if (admin || row.createdBy === session.userId || !isRecord(row.payload)) return [];
			return typeof row.payload.serverId === "string" ? [row.payload.serverId] : [];
		});
		const visible = sharedTargets.length ? await prisma.server.findMany({
			where: { id: { in: sharedTargets }, ...serverTeamWhere(session, "connect") },
			select: { id: true },
		}) : [];
		const visibleIds = new Set(visible.map(server => server.id));
		for (const row of rows) {
			const payload = isRecord(row.payload) ? row.payload : {};
			const mayReadError = admin || row.createdBy === session.userId;
			if (!mayReadError && (typeof payload.serverId !== "string" || !visibleIds.has(payload.serverId))) continue;
			const failed = row.status === JobStatus.FAILED || row.status === JobStatus.CANCELLED;
			states.push({
				id: row.id,
				status: QUICK_SERVICE_JOB_STATUS[row.status],
				action: typeof payload.action === "string" ? payload.action : null,
				slug: typeof payload.slug === "string" ? payload.slug : null,
				error: failed && mayReadError && row.errorMessage ? row.errorMessage.slice(0, QUICK_SERVICE_JOB_ERROR_CHARS) : null,
			});
		}
	}
	return states;
}
