/**
 * Idempotency keys that bind a deployment run, or one of its rollbacks, to the command request it submits. A run is
 * linked in its command's own transaction. A rollback writes its link once the command exists, so recovery finds an
 * interrupted rollback's command by this key alone, and operation-task retention must keep a command an unlinked
 * rollback can still claim (see `pruneOperationTaskHistory`).
 */
export function deploymentCommandKey(runId: string) {
  return `deployment:${runId}`;
}

export function rollbackCommandKey(rollbackId: string) {
  return `deployment-rollback:${rollbackId}`;
}
