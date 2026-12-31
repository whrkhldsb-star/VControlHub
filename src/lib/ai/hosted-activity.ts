import { sessionHasPermission } from "@/lib/auth/authorization";
import type { TeamSession } from "@/lib/auth/team-scope";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { RECENT_TASK_STATUSES } from "@/lib/operations/inputs";
import { commandReceipt } from "@/lib/command/receipt";
import { loadServerDisclosureGrants } from "./hosted-disclosure";

export async function readRecentTasks(params: Record<string, unknown>, session: TeamSession) {
  const status = RECENT_TASK_STATUSES.find((value) => value === params.status);
  const limit = typeof params.limit === "number" ? params.limit : 20;
  const { listOperationTaskResult } = await import("@/lib/operation-task/service");
  const result = await listOperationTaskResult({ limit: 50, sort: "recent", status }, session);
  const canReadCommands = sessionHasPermission(session, "command:read");
  // Jobs, downloads and syncs can depend on path or target grants absent from the list DTO. Never copy those
  // rows, aggregate counts, free-text titles, logs or paths into a permanent chat transcript.
  const tasks = result.tasks
    .filter((task) => ["command", "scheduled", "deployment", "backup"].includes(task.source))
    .slice(0, limit)
    .map((task) => ({
      id: task.id,
      kind: task.taskType ?? task.source,
      status: task.status,
      rawStatus: task.rawStatus ?? null,
      commandRequestId: canReadCommands ? task.commandRequestId ?? null : null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    }));
  return { success: true, data: { tasks } };
}

export async function readCommandResult(params: Record<string, unknown>, session: TeamSession, locale: Locale) {
  const { getCommandRequestDetailForViewer } = await import("@/lib/command/service");
  const request = await getCommandRequestDetailForViewer(session, String(params.id), { stdout: 2_048, stderr: 1_024 });
  if (!request) return { success: false, data: null, error: t("backend.command.requestNotFound", locale) };
  // Keep the result bounded and bind each excerpt to its server for live and subsequent disclosure checks.
  const { connect } = await loadServerDisclosureGrants(session, request.targets.flatMap(({ server }) => server ? [server.id] : []));
  const targets = request.targets.flatMap((target) => target.server && connect.has(target.server.id) ? [{
    serverId: target.server.id,
    serverName: target.server.name,
    status: target.status,
    outcomeUnknown: target.outcomeUnknown,
    ...(request.commandHidden ? {} : {
      exitCode: target.exitCode,
      stdout: target.stdout,
      stderr: target.stderr,
      stdoutTruncated: target.stdoutTruncated,
      stderrTruncated: target.stderrTruncated,
    }),
  }] : []);
  return {
    success: true,
    data: {
      ...commandReceipt(request),
      origin: request.origin,
      approvalReason: request.approvalReason,
      commandHidden: request.commandHidden,
      targets: targets.slice(0, 20),
      targetsTruncated: targets.length > 20,
    },
  };
}
