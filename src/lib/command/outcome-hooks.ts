import { createLogger } from "@/lib/logging";

type CommandOutcomeHooks = {
  project: (commandRequestId: string) => Promise<boolean>;
  recover: () => Promise<{ recovered: number }>;
};

// Next's instrumentation and routes can have separate copies of this module.
// Replacing the process-wide binding also avoids duplicate callbacks on hot reload.
const server = globalThis as typeof globalThis & { __vcontrolhubCommandOutcomes?: CommandOutcomeHooks };
const logger = createLogger("command-outcomes");

export function registerCommandOutcomeHooks(hooks: CommandOutcomeHooks) {
  server.__vcontrolhubCommandOutcomes = hooks;
}

/** The request is already committed. A failed projection can be reconciled independently. */
export async function reportCommandOutcome(commandRequestId: string) {
  try {
    await server.__vcontrolhubCommandOutcomes?.project(commandRequestId);
  } catch (error) {
    logger.warn("Command outcome projection failed", { commandRequestId, error: String(error) });
  }
}

export function recoverCommandOutcomes() {
  return server.__vcontrolhubCommandOutcomes?.recover();
}
