import { prisma } from "@/lib/db";
import { failRelayTask } from "@/lib/downloads/reconcile";
import { scrubTerminalJobPayload } from "@/lib/job/service-lifecycle";
import type { StaleJobHandlers } from "@/lib/job/service-maintenance";
import { logError } from "@/lib/logging";
import { reconcileTerminalPlaybookJobs } from "@/lib/playbook/service";
import { isRecord } from "@/lib/type-guards";

export const staleJobHandlers: StaleJobHandlers = {
  async onExhausted(job, tx) {
    if (job.type === "playbook.run") await reconcileTerminalPlaybookJobs(tx, { jobId: job.id });
    await scrubTerminalJobPayload(job, tx);
  },

  // Relay cleanup can contact another process and delete files. The failed job must be visible first.
  async afterCommit(job, message) {
    if (job.type !== "download.execute" || !isRecord(job.payload)) return;
    const { taskId } = job.payload;
    if (typeof taskId !== "string") return;
    try {
      const task = await prisma.downloadTask.findFirst({
        where: {
          id: taskId, status: "RUNNING",
          OR: [{ relayMode: true }, { aria2Gid: { not: null } }, { agentStorageNodeId: { not: null } }],
        },
      });
      if (task) await failRelayTask(task, message);
    } catch (error) {
      logError(`[DownloadReconcile] Expired job ${job.id} will be retried by the terminal sweep:`, error);
    }
  },
};
