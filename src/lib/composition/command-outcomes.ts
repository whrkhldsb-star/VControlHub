/**
 * Whoever submitted a command learns that it has ended when it ends: after the commit of the end, the command domain
 * runs each submitter's handler below, in the web process and in the worker. A process can stop in between, so each
 * submitter has one catch-up: the AI's and the deployments' run on every command maintenance tick, the scheduled
 * tasks' in the scheduler's own tick. A playbook that waits for its own command keeps asking for it.
 */
import { aiCommandOutcomes } from "@/lib/ai/service";
import { registerCommandOutcomeHandler } from "@/lib/command";
import { settleDeploymentRunsOfCommand, settleDeploymentRunsOfEndedCommands } from "@/lib/deployment/service";
import { recordScheduledRunOutcome } from "@/lib/scheduled-task/service";

registerCommandOutcomeHandler("ai", aiCommandOutcomes);
registerCommandOutcomeHandler("scheduled-task", { project: recordScheduledRunOutcome });
registerCommandOutcomeHandler("deployment", { project: settleDeploymentRunsOfCommand, recover: settleDeploymentRunsOfEndedCommands });
