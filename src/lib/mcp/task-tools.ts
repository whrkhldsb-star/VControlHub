/** `list_recent_tasks`: the task centre's own list, under the token's customer. */
import { z } from "zod";
import { listOperationTaskResult } from "@/lib/operation-task/service";
import { defineTool } from "./tool-types";

const TASK_STATUSES = ["pending", "running", "completed", "failed", "rejected", "cancelled", "paused"] as const;

const listRecentTasks = defineTool({
  name: "list_recent_tasks",
  description: [
    "List the newest operation tasks of VControlHub's task centre, newest first: commands, scheduled runs, file and",
    "backup jobs, downloads, syncs and deployments, each with its kind, status (pending, running, completed, failed,",
    "rejected, cancelled, paused; rawStatus is finer, e.g. PENDING_APPROVAL), title, the servers it ran on, its times",
    "and a link into the website, plus counts of running, failed and approval-waiting tasks. A task with a",
    "commandRequestId is a command request: read its output with get_command_result.",
  ].join(" "),
  input: z.object({
    limit: z.number().int().min(1).max(50).optional().describe("How many tasks to return (1-50, default 20)."),
    status: z.enum(TASK_STATUSES).optional().describe("Only tasks in this state."),
  }).strict(),
  // GET /api/operation-tasks: what it requires of a token, and what it may add to show more sources.
  access: {
    required: ["task:read"],
    optional: ["storage:read", "server:ssh", "storage:manage-node", "command:read", "command:approve", "server:read", "deploy:read", "backup:read", "team:manage"],
    readOnly: true,
  },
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
