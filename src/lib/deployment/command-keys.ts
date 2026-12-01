/**
 * Idempotency keys that bind a deployment run, or one of its rollbacks, to the command request it submits. Recovery
 * finds an interrupted run's command by this key alone, so operation-task retention must keep a command an unlinked
 * run can still claim (see `pruneOperationTaskHistory`).
 */
export function deploymentCommandKey(runId: string, storedKey: string | null) {
  // Older requests used their scoped external key. All new command keys bind to the run ID.
  const legacy = storedKey && !storedKey.startsWith("v2:") ? "deployment:" + storedKey : null;
  // An oversized old command key could never have created a command.
  return legacy && legacy.length <= 300 ? legacy : "deployment:" + runId;
}

export function rollbackCommandKey(rollbackId: string) {
  return `deployment-rollback:${rollbackId}`;
}
