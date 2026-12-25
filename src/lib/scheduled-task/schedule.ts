import { CronExpressionParser } from "cron-parser";
import { APP_TIME_ZONE } from "@/lib/datetime/time-zone";
import { BusinessError, ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

export type CreateScheduledTaskInput = {
  name: string;
  cronExpression?: string;
  scheduleType?: "CRON" | "ONCE";
  runAt?: Date | string | null;
  command: string;
  reason?: string;
  plan?: string;
  verificationCommand?: string;
  rollbackCommand?: string;
  approvalRequired?: boolean;
  /** The person was told that this severe command will run with nobody approving it. */
  acknowledgeRisk?: boolean;
  source?: string;
  templateId?: string | null;
  serverIds: string[];
  expectedOperatingSystem?: "LINUX" | "WINDOWS" | null;
  expectedEndpointFingerprints?: string[];
  createdById?: string;
  /** Optional explicit team; defaults to session.currentTeamId when session is provided. */
  teamId?: string | null;
};

export type UpdateScheduledTaskInput = Partial<Omit<CreateScheduledTaskInput, "expectedEndpointFingerprints" | "source">> & {
  status?: "ACTIVE" | "PAUSED" | "DISABLED";
};

const ONCE_CRON_PLACEHOLDER = "0 0 1 1 *";

export function resolveSchedule(input: Pick<CreateScheduledTaskInput, "scheduleType" | "cronExpression" | "runAt">) {
  const scheduleType = input.scheduleType ?? "CRON";
  if (scheduleType === "ONCE") {
    const runAt = input.runAt instanceof Date ? input.runAt : new Date(input.runAt ?? "");
    if (Number.isNaN(runAt.getTime()) || runAt.getTime() <= Date.now()) {
      throw new ValidationError(t("backend.scheduled-task.futureOnce"));
    }
    return { scheduleType, cronExpression: ONCE_CRON_PLACEHOLDER, runAt, nextRunAt: runAt } as const;
  }
  if (!input.cronExpression?.trim()) throw new ValidationError(t("backend.scheduled-task.invalidCronExpression"));
  // The documented format has five fields. cron-parser also takes six (seconds) and macros such as "@daily"; the
  // minute tick turned a per-second expression into "every minute", and only the form checked this. Rows saved
  // earlier are not touched: computeNextRun still accepts whatever they hold.
  if (input.cronExpression.trim().split(/\s+/).length !== 5) throw new ValidationError(t("backend.scheduled-task.invalidCronExpression"));
  return {
    scheduleType,
    cronExpression: input.cronExpression.trim(),
    runAt: null,
    nextRunAt: computeNextRun(input.cronExpression),
  } as const;
}

export function computeNextRun(cronExpression: string, from: Date = new Date()): Date {
  try {
    const interval = CronExpressionParser.parse(cronExpression, {
      currentDate: from,
      tz: APP_TIME_ZONE,
    });
    return interval.next().toDate();
  } catch {
    throw new ValidationError(t("backend.scheduled-task.invalidCronExpression"));
  }
}

export function changesScheduleDefinition(
  existing: { scheduleType: string; cronExpression: string; runAt: Date | null },
  input: Pick<UpdateScheduledTaskInput, "scheduleType" | "cronExpression" | "runAt">,
) {
  if (input.scheduleType !== undefined && input.scheduleType !== existing.scheduleType) return true;
  if (existing.scheduleType === "CRON") {
    const normalize = (value: string) => value.trim().replace(/\s+/g, " ");
    return input.cronExpression !== undefined && normalize(input.cronExpression) !== normalize(existing.cronExpression);
  }
  if (input.runAt !== undefined) {
    const next = input.runAt === null ? null : new Date(input.runAt).getTime();
    const current = existing.runAt ? existing.runAt.getTime() : null;
    if (next !== current) return true;
  }
  return false;
}

/**
 * The fields a status change sets. Resuming computes the next run (a ONCE
 * task whose time has passed cannot resume); pausing or disabling clears it.
 * Either way a pending claim belongs to the state before.
 */
export function statusTransitionData(task: {
  status: "ACTIVE" | "PAUSED" | "DISABLED";
  scheduleType: string;
  cronExpression: string;
  runAt: Date | null;
}) {
  if (task.status !== "ACTIVE") return { status: task.status, nextRunAt: null, claimedOccurrenceAt: null };
  if (task.scheduleType === "ONCE" && (!task.runAt || task.runAt.getTime() <= Date.now())) {
    throw new BusinessError(t("backend.scheduled-task.completedCannotResume"));
  }
  return {
    status: task.status,
    nextRunAt: task.scheduleType === "ONCE" ? task.runAt : computeNextRun(task.cronExpression),
    claimedOccurrenceAt: null,
  };
}
