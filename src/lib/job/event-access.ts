import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { filterLegacyJobTargets, jobVisibilityWhere } from "./visibility";

export async function requireJobForEvents(id: string, session: SessionPayload) {
  const canDrill = sessionHasPermission(session, "backup:restore");
  const visibility = jobVisibilityWhere(session);
  // The journal link follows the platform backup across a customer selection.
  const where = canDrill && session.currentTeamId
    ? { OR: [visibility, { type: "backup.drill", teamId: null, targetServerId: null }] }
    : visibility;
  const job = await prisma.job.findFirst({
    where: { id, ...where },
    select: { id: true, type: true, targetServerId: true, payload: true },
  });
  if (!job || (job.type === "backup.drill" && !canDrill) || !(await filterLegacyJobTargets([job], session)).length) {
    throw new NotFoundError(apiCopy("apiCopy.task.not.found.b19fa293"));
  }
  return { id: job.id, type: job.type };
}
