import { createLogger } from "@/lib/logging";

/**
 * What a submitter of commands does when one of its requests ends. `project` runs after the commit of the end and may
 * run again for the same request. `recover` catches up on what a process that stopped between that commit and
 * `project` left out; the command maintenance runs it on every tick.
 */
export type CommandOutcomeHandler = {
  project: (commandRequestId: string) => Promise<unknown>;
  recover?: () => Promise<{ recovered: number }>;
};

// Next's instrumentation and routes can have separate copies of this module.
// One process-wide table, keyed by submitter, also avoids duplicate callbacks on hot reload.
const server = globalThis as typeof globalThis & { __vcontrolhubCommandOutcomeHandlers?: Map<string, CommandOutcomeHandler> };
const logger = createLogger("command-outcomes");

function handlers() {
  return server.__vcontrolhubCommandOutcomeHandlers ??= new Map();
}

export function registerCommandOutcomeHandler(submitter: string, handler: CommandOutcomeHandler) {
  handlers().set(submitter, handler);
}

/** The request is already committed. A failed handler is caught up by its `recover`. */
export async function reportCommandOutcome(commandRequestId: string) {
  for (const [submitter, handler] of handlers()) {
    try {
      await handler.project(commandRequestId);
    } catch (error) {
      logger.warn("Command outcome projection failed", { submitter, commandRequestId, error: String(error) });
    }
  }
}

/** Each submitter's catch-up; one that fails leaves the others running. */
export async function recoverCommandOutcomes() {
  const recovered: Array<{ submitter: string; recovered: number }> = [];
  for (const [submitter, handler] of handlers()) {
    if (!handler.recover) continue;
    try {
      recovered.push({ submitter, recovered: (await handler.recover()).recovered });
    } catch (error) {
      logger.warn("Command outcome recovery failed", { submitter, error: String(error) });
    }
  }
  return recovered;
}
