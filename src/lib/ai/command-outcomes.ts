import { registerCommandOutcomeHooks } from "@/lib/command";
import { createLogger } from "@/lib/logging";

// Both Next instrumentation and the standalone worker load the AI worker module.
// Bind on import so web-only processes also project rejections and cancellations.
registerCommandOutcomeHooks({
  async project(commandRequestId) {
    const { projectCommandOutcomeToHostedAction } = await import("./hosted-outcome");
    return projectCommandOutcomeToHostedAction(commandRequestId);
  },
  async recover() {
    const [{ recoverInterruptedHostedActions }, { announceWaitingCards }] = await Promise.all([import("./hosted-artifacts"), import("./waiting-cards")]);
    await announceWaitingCards().catch((error) => createLogger("ai-waiting-cards").warn("could not announce waiting cards", { error: String(error) }));
    return recoverInterruptedHostedActions();
  },
});
