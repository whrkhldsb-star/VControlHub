import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { enqueueJob } from "@/lib/job/service";
import { manualRunInitiator } from "./approval-identity";

export const COMMAND_EXECUTION_JOB_TYPE = "command.execution";

export type CommandExecutionJobPayload = {
	commandRequestId: string;
	executionEpoch: number;
	summary?: string;
	requestedAt?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function parseCommandExecutionJobPayload(
	payload: Prisma.JsonValue,
): CommandExecutionJobPayload {
	if (!isRecord(payload)) throw new Error("Command execution task payload invalid");
	const commandRequestId =
		typeof payload.commandRequestId === "string" && payload.commandRequestId.trim()
			? payload.commandRequestId.trim()
			: null;
	if (!commandRequestId) throw new Error("Command execution task missing commandRequestId");
	const rawEpoch = payload.executionEpoch;
	const executionEpoch =
		typeof rawEpoch === "number" && Number.isInteger(rawEpoch) && rawEpoch >= 0
			? rawEpoch
			: 0;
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
}, client: Prisma.TransactionClient = prisma) {
	const commandRequestId = input.commandRequestId?.trim();
	if (!commandRequestId) throw new Error("Command execution task missing commandRequestId");
	const request = await client.commandRequest.findUnique({
		where: { id: commandRequestId },
		select: { teamId: true, requesterId: true, idempotencyKey: true, executionEpoch: true },
	});
	const executionEpoch = input.executionEpoch ?? request?.executionEpoch ?? 0;
	const runInitiatorId = manualRunInitiator(request?.idempotencyKey ?? null);
	return enqueueJob({
		type: COMMAND_EXECUTION_JOB_TYPE,
		title: `Execute command ${commandRequestId}`,
		payload: {
			commandRequestId,
			executionEpoch,
			summary: input.summary,
			...(runInitiatorId && request ? { runInitiatorId, planAuthorId: request.requesterId } : {}),
			requestedAt: new Date().toISOString(),
		},
		priority: 0,
		maxAttempts: 1,
		teamId: request?.teamId ?? null,
		createdBy: request?.requesterId ?? null,
	}, client);
}
