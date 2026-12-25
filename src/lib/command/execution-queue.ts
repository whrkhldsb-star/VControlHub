import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { enqueueJob } from "@/lib/job/service";
import { manualRunInitiator } from "./approval-identity";
import { verifyLockedCommandContent } from "./reviewed-content";
import { isRecord } from "@/lib/type-guards";

export const COMMAND_EXECUTION_JOB_TYPE = "command.execution";

export type CommandExecutionJobPayload = {
  commandRequestId: string;
  executionEpoch: number;
  summary?: string;
  requestedAt?: string;
};

export function parseCommandExecutionJobPayload(
  payload: Prisma.JsonValue,
): CommandExecutionJobPayload {
  if (!isRecord(payload)) throw new Error("Command execution task payload invalid");
  const commandRequestId =
    typeof payload.commandRequestId === "string" && payload.commandRequestId.trim()
      ? payload.commandRequestId.trim()
      : null;
  if (!commandRequestId) throw new Error("Command execution task missing commandRequestId");
  const executionEpoch = payload.executionEpoch;
  if (typeof executionEpoch !== "number" || !Number.isInteger(executionEpoch) || executionEpoch < 0) {
    throw new Error("Command execution task missing executionEpoch");
  }
  return {
    commandRequestId,
    executionEpoch,
    summary: typeof payload.summary === "string" ? payload.summary : undefined,
    requestedAt: typeof payload.requestedAt === "string" ? payload.requestedAt : undefined,
  };
}

export async function enqueueCommandExecutionJob(input: {
  commandRequestId: string;
  executionEpoch?: number;
  summary?: string;
}, client?: Prisma.TransactionClient): Promise<Awaited<ReturnType<typeof enqueueJob>>> {
  const commandRequestId = input.commandRequestId?.trim();
  if (!commandRequestId) throw new Error("Command execution task missing commandRequestId");
  if (!client) return prisma.$transaction(tx => enqueueCommandExecutionJob(input, tx));
  const request = await client.commandRequest.findUnique({
    where: { id: commandRequestId },
    select: { teamId: true, requesterId: true, idempotencyKey: true, executionEpoch: true, policyEvidence: true },
  });
  if (!request) throw new Error("Command request not found");
  const executionEpoch = input.executionEpoch ?? request.executionEpoch ?? 0;
  await verifyLockedCommandContent(client, commandRequestId, request);
  const runInitiatorId = manualRunInitiator(request.idempotencyKey);
  return enqueueJob({
    type: COMMAND_EXECUTION_JOB_TYPE,
    title: `Execute command ${commandRequestId}`,
    payload: {
      commandRequestId,
      executionEpoch,
      summary: input.summary,
      ...(runInitiatorId && { runInitiatorId, planAuthorId: request.requesterId }),
      requestedAt: new Date().toISOString(),
    },
    priority: 0,
    maxAttempts: 1,
    teamId: request.teamId,
    createdBy: request.requesterId,
  }, client);
}
