import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";

export const cmdExecLogger = createLogger("command-execution");

// Losing execution evidence must not replace a persisted transport outcome.
export async function writeExecutionLog(args: Prisma.ExecutionLogCreateArgs) {
  try {
    await prisma.executionLog.create(args);
  } catch (error) {
    cmdExecLogger.warn("Could not persist command execution log", {
      commandRequestId: args.data.commandRequestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export const COMMAND_WORKER_ID = `${process.pid}-${randomUUID()}`;

export async function lockDispatchParent(tx: Prisma.TransactionClient, id: string) {
  if (typeof tx.$queryRaw === "function") {
    await lockForTransaction(tx, "command-dispatch", id);
    await tx.$queryRaw`SELECT id FROM command_requests WHERE id = ${id} FOR UPDATE`;
  }
}

export function reservationFence(target: { startedAt: Date | null }, epoch?: number): Prisma.CommandTargetWhereInput {
  return epoch === undefined ? {} : { startedAt: target.startedAt, commandRequest: { executionEpoch: epoch, workerId: COMMAND_WORKER_ID } };
}

/** Take the same parent row lock as recovery before inspecting/updating a reservation. A relation
 * predicate alone could use a pre-recovery snapshot while waiting on the child row. */
export async function writeReservation(id: string, epoch: number | undefined, args: Prisma.CommandTargetUpdateManyArgs) {
  if (epoch === undefined) return prisma.commandTarget.updateMany(args);
  return prisma.$transaction(async tx => {
    await lockDispatchParent(tx, id);
    return tx.commandTarget.updateMany(args);
  });
}

export const TERMINAL_TARGET_STATUSES = new Set([
  "CANCELLED",
  "COMPLETED",
  "FAILED",
  "REJECTED",
]);

/** Request statuses that must not spawn new SSH (recovery may mark FAILED first). */
export const TERMINAL_REQUEST_STATUSES = new Set([
  "CANCELLED",
  "COMPLETED",
  "FAILED",
  "REJECTED",
]);
