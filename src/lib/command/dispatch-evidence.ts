/**
 * Whether a command target's command can have reached its server.
 *
 * Every transport stamps the target before any remote work: SSH dispatch writes `sshDispatchedAt` (and the
 * `executionChannel` "SSH"), an Agent claim writes `executionChannel` "AGENT", and both leave `outcomeUnknown` set
 * until a result settles it. A refusal before dispatch (authorization revoked, missing credentials, unpinned host
 * key, changed endpoint, Windows without an Agent) fails the target with none of them, as does a halted or cancelled
 * queue. Those targets are known never to have run anything.
 */
export const DISPATCH_EVIDENCE_SELECT = {
  serverId: true,
  status: true,
  exitCode: true,
  outcomeUnknown: true,
  executionChannel: true,
  sshDispatchedAt: true,
} as const;

export type DispatchEvidence = {
  status: string;
  exitCode: number | null;
  outcomeUnknown: boolean;
  executionChannel: string | null;
  sshDispatchedAt: Date | null;
};

const FINISHED = new Set(["COMPLETED", "FAILED", "REJECTED", "CANCELLED"]);

/**
 * Whether nobody knows how the target ended. The marker is set when the command is sent and cleared when its result
 * is stored, so while the target still runs it says nothing: a reader told "unknown, check before you retry" then
 * would start a second copy of a command that is doing fine.
 */
export function isOutcomeUnknown(target: { status: string; outcomeUnknown?: unknown }): boolean {
  return target.outcomeUnknown === true && FINISHED.has(target.status);
}

/**
 * True unless the target is known never to have been dispatched. A completed target ran; a dispatch marker or an
 * unconfirmed transport means it may have.
 */
export function targetMayHaveRun(target: DispatchEvidence): boolean {
  if (target.status === "COMPLETED") return true;
  if (target.sshDispatchedAt != null || target.executionChannel != null || target.outcomeUnknown) return true;
  // compat(remove by 2027-06-30): targets that failed before the dispatch markers existed (2026-11-19) carry no marker,
  // and stay in the command history until it is pruned. An exit code other than the executor's own (255 for a refusal
  // or lost transport, 130 for a cancellation) is a remote process's result, so such a target may have run.
  return target.status === "FAILED" && target.exitCode !== null && target.exitCode !== 255 && target.exitCode !== 130;
}
