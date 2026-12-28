import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import type { CommandOrigin, Prisma } from "@prisma/client";
import { jobTokenSession } from "@/lib/auth/job-token-session";
import { loadApiTokenOwnerSession, loadJobOwnerSession } from "@/lib/auth/owner-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { isRecord } from "@/lib/type-guards";

type DispatchOptions = {
  requireExecutePermission?: boolean;
  policyEvidence?: unknown;
  origin?: CommandOrigin;
  riskLevel?: string | null;
  db?: Pick<Prisma.TransactionClient, "user" | "team" | "server" | "apiToken">;
};

/**
 * Shared live authorization re-check for background workers that execute
 * commands on behalf of a stored `requesterId` with no live session
 * (playbook runs, scheduled-task dispatch, …).
 *
 * A stored requester id is not proof of current privilege: the user may have
 * been disabled, demoted (lost command:execute), put into
 * must-change-password, or removed from the target team since the automation
 * was created. Re-derive everything from the DB at execution time:
 *   1. user exists, is enabled, not in must-change-password
 *      (loadApiTokenOwnerSession returns null otherwise),
 *   2. currently holds command:execute,
 *   3. has the command permission in the target team (unless platform admin).
 *
 * Kept as the single source of truth so the playbook and scheduled-task paths
 * cannot drift apart (they previously had only one of the two guarded).
 *
 * `command:execute` is the permission to run commands without anyone's approval.
 * A request a reviewer has approved runs on the reviewer's decision (the requester
 * cannot review their own request), so it passes `requireExecutePermission: false`:
 * a member who may only create requests can still have a command approved and run,
 * which is what the submit → approve → run flow is for. Everything else above still
 * applies to them.
 */
export async function assertRequesterMayExecuteCommand(
  requesterId: string,
  teamId: string | null,
  serverId?: string,
  options: DispatchOptions = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const db = options.db ?? prisma;
  const accountSession = await loadApiTokenOwnerSession(requesterId, undefined, db);
  if (!accountSession) {
    return { ok: false, reason: encodeStructuredMessage({ code: "backend.stored.requester.inactive" }) };
  }
  const platformAdmin = sessionHasPermission(accountSession, "team:manage");
  if (!platformAdmin && !teamId) {
    return { ok: false, reason: encodeStructuredMessage({ code: "backend.stored.requester.noCustomer" }) };
  }
  // The command's customer, not the one an administrator has selected now.
  const teamSession = await loadJobOwnerSession(requesterId, teamId, db);
  if (!teamSession) {
    return { ok: false, reason: encodeStructuredMessage({ code: "backend.stored.requester.notMember" }) };
  }
  if (options.requireExecutePermission === false && !sessionHasPermission(teamSession, "command:create")) {
    return { ok: false, reason: encodeStructuredMessage({ code: "backend.stored.requester.noCreateInTeam" }) };
  }
  if (options.requireExecutePermission !== false && !sessionHasPermission(teamSession, "command:execute")) {
    return { ok: false, reason: encodeStructuredMessage({
      code: platformAdmin ? "backend.stored.requester.noExecute" : "backend.stored.requester.noExecuteInTeam",
    }) };
  }
  let actor = teamSession;
  const { policyEvidence, riskLevel, origin } = options;
  if (options.requireExecutePermission !== false && isRecord(policyEvidence) && "apiToken" in policyEvidence) {
    const token = policyEvidence.apiToken;
    const denied = { ok: false as const, reason: encodeStructuredMessage({ code: "backend.stored.requester.tokenUnavailable" }) };
    if (!isRecord(token) || !teamId || teamSession.userId !== requesterId || teamSession.currentTeamId !== teamId) return denied;
    // Older token evidence predates the mode. Only a known ordinary risk can use its default.
    if (token.approvalMode !== undefined && token.approvalMode !== "high_risk" && token.approvalMode !== "never") return denied;
    const required = origin === "DEPLOYMENT" || origin === "DEPLOYMENT_ROLLBACK" ? "deploy:run" : "command:create";
    const tokenSession = await jobTokenSession(teamSession, token.id, "command:execute", {
      db, optional: [required], requireUnattended: token.approvalMode === "never" || (riskLevel !== "low" && riskLevel !== "medium"),
    });
    if (!tokenSession || !sessionHasPermission(tokenSession, required)) return denied;
    actor = tokenSession;
  }
  if (serverId && !await db.server.findFirst({
    where: { AND: [{ id: serverId, enabled: true }, serverTeamWhere(actor, "connect")] },
    select: { id: true },
  })) {
    return { ok: false, reason: encodeStructuredMessage({ code: "backend.stored.requester.targetUnavailable" }) };
  }
  return { ok: true };
}
