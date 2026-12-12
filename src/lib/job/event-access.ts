import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { filterLegacyJobTargets, jobVisibilityWhere } from "./visibility";

export async function requireJobForEvents(id: string, session: SessionPayload) {
  const job = await prisma.job.findFirst({
    where: { id, ...jobVisibilityWhere(session) },
    select: { id: true, type: true, targetServerId: true, payload: true },
  });
  if (!job || !(await filterLegacyJobTargets([job], session)).length) {
    throw new NotFoundError(apiCopy("apiCopy.task.not.found.b19fa293"));
  }
  return { id: job.id, type: job.type };
}
