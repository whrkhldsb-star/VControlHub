import type { ScheduledTask } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { TeamSession } from "@/lib/auth/team-scope";
import { canReadCommandBody } from "@/lib/command/visibility";

/** Whether this reader may see what a task runs and what its runs produced (its author, or an approver). */
export function canReadScheduledTaskBody(task: Pick<ScheduledTask, "createdById">, session: TeamSession): boolean {
  const canRead = sessionHasPermission(session, "command:read")
    || (Boolean(session.userId) && task.createdById === session.userId && sessionHasPermission(session, "command:create"));
  return canRead && canReadCommandBody(session.userId, task.createdById, sessionHasPermission(session, "command:approve"));
}

export function projectScheduledTask<T extends Pick<ScheduledTask, "command" | "createdById" | "reason" | "plan" | "verificationCommand" | "rollbackCommand" | "lastResult">>(task: T, session: TeamSession) {
  if (canReadScheduledTaskBody(task, session)) return task;
  return { ...task, command: "", reason: null, plan: null, verificationCommand: null, rollbackCommand: null, lastResult: null };
}
