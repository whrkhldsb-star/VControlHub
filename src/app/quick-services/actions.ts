"use server";

import { requirePermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager, teamWhere } from "@/lib/auth/team-scope";
import { readQuickServiceJobStates, type QuickServiceJobState } from "@/lib/quick-service/job-worker";

/**
 * Where the lifecycle jobs this page queued stand. The page polls it while a job runs, so a card stays busy
 * until the worker has finished and a failure arrives with its reason. Only Quick Services jobs the caller
 * may see answer: their own, their customer's, or any for a platform administrator.
 */
export async function getQuickServiceJobStatesAction(jobIds: string[]): Promise<{ jobs: QuickServiceJobState[] }> {
	const session = await requirePermission("docker:manage");
	const ids = Array.isArray(jobIds) ? jobIds.filter((id): id is string => typeof id === "string") : [];
	const admin = isGlobalTeamManager(session);
	const jobs = await readQuickServiceJobStates(ids, {
		userId: session.userId,
		seesEveryError: admin,
		// A platform administrator's hub-host jobs carry no customer: they are theirs to follow whatever customer they view.
		scope: admin ? {} : { OR: [{ createdBy: session.userId }, teamWhere(session)] },
	});
	return { jobs };
}
