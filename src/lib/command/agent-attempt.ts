/** A tagged ID binds a durable Agent receipt to its rollout epoch without mutating historical receipts. */
export function agentAttemptId(epoch: number, targetId: string) { return `cmd-e${epoch}-${targetId}`; }
export function agentAttemptEpoch(id: string) {
  const match = /^cmd-e(\d+)-/.exec(id);
  return match ? Number(match[1]) : undefined;
}
