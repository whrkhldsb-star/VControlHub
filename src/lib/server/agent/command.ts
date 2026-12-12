import { agentAttemptId } from "@/lib/command/agent-attempt";
import { CommandCancellationUnconfirmedError } from "@/lib/command/cancellation-error";
import { LeaseLostError } from "@/lib/job/heartbeat-runner";
import { executeAgentCommand, type AgentCommand } from "@/lib/ssh/agent-transport";

export async function executeCommandWithAgent(input: AgentCommand & {
  reservation?: { commandRequestId: string; epoch: number; workerId: string; startedAt: Date | null };
}) {
  const attempt = input.reservation;
  return executeAgentCommand(input, {
    unconfirmedError: () => new CommandCancellationUnconfirmedError(),
    reserveJob: attempt ? async (tx) => {
      await tx.$queryRaw`SELECT id FROM command_requests WHERE id = ${attempt.commandRequestId} FOR SHARE`;
      const owned = input.commandTargetId && await tx.commandTarget.findFirst({
        where: {
          id: input.commandTargetId, commandRequestId: attempt.commandRequestId, serverId: input.serverId,
          status: "RUNNING", startedAt: attempt.startedAt,
          commandRequest: { status: "RUNNING", executionEpoch: attempt.epoch, workerId: attempt.workerId },
        },
        select: { id: true },
      });
      if (!owned || !input.commandTargetId) throw new LeaseLostError(attempt.commandRequestId);
      return agentAttemptId(attempt.epoch, input.commandTargetId);
    } : undefined,
  });
}
