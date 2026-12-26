/**
 * Whoever submitted a command learns that it has ended when it ends: after the commit of the end, the command domain
 * runs each submitter's handler below, in the web process and in the worker. A process can stop in between, so each
 * submitter has one catch-up: the AI's and the deployments' run on every command maintenance tick, the scheduled
 * tasks' in the scheduler's own tick. A playbook that waits for its own command keeps asking for it.
 */
import { aiCommandOutcomes } from "@/lib/ai/command-outcomes";
import { registerCommandOutcomeHandler } from "@/lib/command/outcome-hooks";

// Register at boot, but only load the submitters' command execution dependencies when there is work to project.
registerCommandOutcomeHandler("ai", aiCommandOutcomes);
registerCommandOutcomeHandler("scheduled-task", {
  async project(id) {
    const { recordScheduledRunOutcome } = await import("@/lib/scheduled-task/service");
    return recordScheduledRunOutcome(id);
  },
});
registerCommandOutcomeHandler("deployment", {
  async project(id) {
    const { settleDeploymentRunsOfCommand } = await import("@/lib/deployment/service");
    return settleDeploymentRunsOfCommand(id);
  },
  async recover() {
    const { settleDeploymentRunsOfEndedCommands } = await import("@/lib/deployment/service");
    return settleDeploymentRunsOfEndedCommands();
  },
});
