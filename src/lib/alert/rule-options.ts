import { sessionHasPermission } from "@/lib/auth/authorization";
import { activeCustomerTeamWhere, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { collectOptionPages } from "@/lib/db/collect-option-pages";

/** The editor only needs names and ownership, even when the session can read full profiles and playbook steps. */
export async function listAlertRuleOptions(session: TeamSession) {
  const select = { id: true, name: true, teamId: true } as const;
  const orderBy = [{ createdAt: "desc" as const }, { id: "desc" as const }];
  const [servers, playbooks] = await Promise.all([
    sessionHasPermission(session, "server:read") ? collectOptionPages(page => prisma.server.findMany({
      where: serverTeamWhere(session), select, orderBy, ...page,
    })) : [],
    sessionHasPermission(session, "playbook:read") ? collectOptionPages(page => prisma.playbook.findMany({
      where: activeCustomerTeamWhere(session), select: { ...select, enabled: true }, orderBy, ...page,
    })) : [],
  ]);
  return { servers, playbooks };
}
