import { JobStatus, type Prisma } from "@prisma/client";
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
	viewer: { userId: string; seesEveryError: boolean; scope: Prisma.JobWhereInput },
): Promise<QuickServiceJobState[]> {
	const ids = [...new Set(jobIds.filter(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id)))];
	const states: QuickServiceJobState[] = [];
	for (let offset = 0; offset < ids.length; offset += QUICK_SERVICE_JOB_STATE_LIMIT) {
		const batch = ids.slice(offset, offset + QUICK_SERVICE_JOB_STATE_LIMIT);
		const rows = await prisma.job.findMany({
			where: { AND: [{ id: { in: batch }, type: QUICK_SERVICE_JOB_TYPE }, viewer.scope] },
			select: { id: true, status: true, payload: true, errorMessage: true, createdBy: true },
			take: batch.length,
		});
		for (const row of rows) {
			const payload = isRecord(row.payload) ? row.payload : {};
			const failed = row.status === JobStatus.FAILED || row.status === JobStatus.CANCELLED;
			const mayReadError = viewer.seesEveryError || row.createdBy === viewer.userId;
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
