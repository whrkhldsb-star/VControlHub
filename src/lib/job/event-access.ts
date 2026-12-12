import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";

export async function requireJobForEvents(id: string, session: SessionPayload) {
  const teamScope = teamWhere(session);
  const where = sessionHasPermission(session, "team:manage")
    ? { id, ...teamScope }
    : { AND: [{ id }, teamScope, { createdBy: session.userId }] };
  const job = await prisma.job.findFirst({ where, select: { id: true, type: true } });
  if (!job) {
    throw new NotFoundError(apiCopy("apiCopy.task.not.found.b19fa293"));
  }
  return job;
}
