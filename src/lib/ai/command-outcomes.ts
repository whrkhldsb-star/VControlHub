import type { CommandOutcomeHandler } from "@/lib/command/outcome-hooks";
import { createLogger } from "@/lib/logging";

/** A card learns how its request ended; the catch-up also settles actions an ended process left running. */
export const aiCommandOutcomes: CommandOutcomeHandler = {
  async project(commandRequestId) {
    const { projectCommandOutcomeToHostedAction } = await import("./hosted-outcome");
    return projectCommandOutcomeToHostedAction(commandRequestId);
  },
  async recover() {
    const [{ recoverInterruptedHostedActions }, { announceWaitingCards }] = await Promise.all([import("./hosted-artifacts"), import("./waiting-cards")]);
    await announceWaitingCards().catch((error) => createLogger("ai-waiting-cards").warn("could not announce waiting cards", { error: String(error) }));
    return recoverInterruptedHostedActions();
  },
};
