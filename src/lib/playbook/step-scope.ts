import type { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { liveCustomerRowsWhere, serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { assertWholeOnWindows } from "@/lib/command";
import { prisma } from "@/lib/db";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { canReceivePlaybookNotification } from "./notification-recipient";
import { PLAYBOOK_COMMAND_PERMISSION } from "./permissions";
import type { PlaybookStep } from "./types";

/** Every server the command steps run on. */
export function playbookServerIds(steps: PlaybookStep[]): string[] {
  return [...new Set(steps.flatMap((step) => (step.type === "run_command" ? step.config.serverIds : [])))];
}

/**
 * Reject playbook steps that target servers outside the caller's team.
 * Defense-in-depth: executor also scopes createCommandRequest by teamId,
 * but validation at write-time prevents storing an IDOR payload that would
 * later fail (or worse, succeed under a stale null teamId stamp).
 */
async function assertPlaybookCommandServersInScope(
  steps: PlaybookStep[],
  session?: TeamSession | null,
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  const serverIds = playbookServerIds(steps);
  if (serverIds.length === 0) return;

  const scope = session ? serverTeamWhere(session, "connect") : liveCustomerRowsWhere();
  const servers = await db.server.findMany({
    where: { id: { in: serverIds }, ...scope },
    select: { id: true },
  });
  if (servers.length !== serverIds.length) {
    throw new ValidationError(
      apiCopy("apiCopy.one.or.more.playbook.command.targets.were.not.found.or.are.outsi.b0efee60"),
    );
  }
}

/**
 * Reject send_notification recipients outside the caller's user directory scope.
 * Without this, a team playbook author can store any userId and the worker will
 * create cross-tenant inbox rows (notification IDOR).
 */
async function assertPlaybookNotificationRecipientsInScope(steps: PlaybookStep[], teamId: string | null) {
  const recipients = new Set(steps.flatMap((step) => step.type === "send_notification" ? [step.config.recipientUserId] : []));
  for (const id of recipients) {
    if (!await canReceivePlaybookNotification(id, teamId)) {
      throw new ValidationError(apiCopy("apiCopy.one.or.more.playbook.notification.recipients.were.not.found.or.a.69400842"));
    }
  }
}

/**
 * A playbook with run_command steps is a command-execution vector. Require the
 * author to actually hold command:execute so `playbook:manage` alone cannot be
 * used to author (and later auto-trigger) command execution — closing the
 * permission-decoupling bypass. The worker also re-checks at execution time
 * (defense in depth), but rejecting at write time gives immediate feedback.
 */
function assertPlaybookCommandAuthoring(
  steps: PlaybookStep[],
  session?: TeamSession | null,
): void {
  if (!session) return;
  const hasCommandStep = steps.some((step) => step.type === "run_command");
  if (hasCommandStep && !sessionHasPermission(session, PLAYBOOK_COMMAND_PERMISSION)) {
    throw new ForbiddenError(
      apiCopy("apiCopy.playbooks.with.command.steps.require.the.command.execute.permiss.e411b7bc"),
    );
  }
}

export async function assertPlaybookCommandStepsInScope(
  steps: PlaybookStep[],
  session?: TeamSession | null,
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  assertPlaybookCommandAuthoring(steps, session);
  await assertPlaybookCommandServersInScope(steps, session, db);
}

export async function assertPlaybookStepsInScope(steps: PlaybookStep[], teamId: string | null, session?: TeamSession | null): Promise<void> {
  await assertPlaybookCommandStepsInScope(steps, session);
  for (const step of steps) {
    if (step.type === "run_command") await assertWholeOnWindows(step.config.command, step.config.serverIds);
  }
  await assertPlaybookNotificationRecipientsInScope(steps, teamId);
}
