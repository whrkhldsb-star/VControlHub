import { registerCommandOutcomeHooks } from "@/lib/command";

// Both Next instrumentation and the standalone worker load the AI worker module.
// Bind on import so web-only processes also project rejections and cancellations.
registerCommandOutcomeHooks({
  async project(commandRequestId) {
    const { projectCommandOutcomeToHostedAction } = await import("./hosted-outcome");
    return projectCommandOutcomeToHostedAction(commandRequestId);
  },
  async recover() {
    const { recoverInterruptedHostedActions } = await import("./hosted-artifacts");
    return recoverInterruptedHostedActions();
  },
});
