import type { SessionPayload } from "@/lib/auth/session";

/**
 * Whether the caller may see how an incident's notifications were delivered: the channels still pending, the last
 * delivery error and who is on call. Those belong to whoever owns the rule. A customer sees incidents on its own
 * servers raised by the platform's fleet-wide rules too, but their delivery state describes the owner's mail
 * server, bot and administrators.
 */
export function canSeeIncidentDelivery(
  session: Pick<SessionPayload, "roles" | "currentTeamId">,
  rule: { teamId: string | null } | null | undefined,
): boolean {
  if (session.roles?.includes("admin")) return true;
  return Boolean(rule?.teamId) && rule?.teamId === session.currentTeamId;
}

/**
 * Who answers for an incident, as the list tells the page. A customer sees the incidents a platform rule
 * raised on its own servers, but acknowledging one would silence the platform's paging and escalation:
 * `acknowledgeAlertIncident` refuses it, so the page shows "managed by platform" where the button would
 * only ever answer "not found".
 */
export function incidentOwnership(
  session: Pick<SessionPayload, "roles" | "currentTeamId">,
  rule: { teamId: string | null } | null | undefined,
): { canAcknowledge: boolean; ownedByPlatform: boolean } {
  const ownedByPlatform = !rule?.teamId;
  const canAcknowledge = session.roles?.includes("admin") === true
    || (Boolean(rule?.teamId) && rule?.teamId === session.currentTeamId);
  return { canAcknowledge, ownedByPlatform };
}
