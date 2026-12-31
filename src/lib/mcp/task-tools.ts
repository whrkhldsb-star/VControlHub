/** `list_recent_tasks`: the task centre's own list, under the token's customer. */
import { listOperationTaskResult } from "@/lib/operation-task/service";
import { bearerAccess, taskRead } from "@/lib/operations/access";
import { recentTasksInput } from "@/lib/operations/inputs";
import { defineTool } from "./tool-types";

const listRecentTasks = defineTool({
  name: "list_recent_tasks",
  description: [
    "List the newest operation tasks of VControlHub's task centre, newest first: commands, scheduled runs, file and",
    "backup jobs, downloads, syncs and deployments, each with its kind, status (pending, running, completed, failed,",
    "rejected, cancelled, paused; rawStatus is finer, e.g. PENDING_APPROVAL), title, the servers it ran on, its times",
    "and a link into the website, plus counts of running, failed and approval-waiting tasks. A task with a",
    "commandRequestId is a command request: read its output with commands (result).",
  ].join(" "),
  input: recentTasksInput,
  access: bearerAccess(taskRead, true),
  annotations: { title: "List recent tasks", readOnlyHint: true, openWorldHint: false },
  async run(input, session, context) {
    const result = await listOperationTaskResult({ limit: input.limit ?? 20, sort: "recent", ...(input.status ? { status: input.status } : {}) }, session);
    return {
      counts: result.counts,
      tasks: result.tasks.map((task) => ({
        id: task.id,
        kind: task.taskType ?? task.source,
        source: task.source,
        title: task.title,
        status: task.status,
        rawStatus: task.rawStatus ?? null,
        servers: (task.targetEvidence ?? []).map((target) => target.label),
        commandRequestId: task.commandRequestId ?? null,
        progress: task.progress ?? null,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        url: task.href ? context.links.page(task.href) : null,
      })),
    };
  },
});

export const taskTools = [listRecentTasks];
