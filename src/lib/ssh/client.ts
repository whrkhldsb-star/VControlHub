import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { usesAgentOnly } from "./client-connection";
import { executeSshCommand, type RemoteCommandInput } from "./client-session";

export {
  buildSshParamsFromServer,
  connectSsh,
  createVerifiedSshConfig,
  resolvePinnedCustomerSshHost,
  type SshConnectionParams,
} from "./client-connection";
export {
  listRemoteDirectory,
  listRemoteDirectoryPage,
  RemoteDanglingLinkError,
  resolveRemoteHomeDirectory,
  resolveRemoteRealPath,
  statRemoteEntry,
  statRemoteTargetTypes,
  type RemoteTargetType,
  type SftpListEntry,
  type SftpStatEntry,
} from "./client-directory";
export { createRemoteDirectory, deleteRemoteFile, renameRemoteFile } from "./client-mutations";
export { closeSshPool } from "./client-session";
export { AGENT_FILE_MAX_BYTES, readRemoteFile, writeRemoteFile } from "./client-transfer";

/** Execute a command on a remote server via SSH and return stdout/stderr/exit code */
export async function execRemoteCommand(input: RemoteCommandInput): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
 input.signal?.throwIfAborted();
 const tryAgent = Boolean(input.agentServerId && input.stdin === undefined && (input.preferAgent || usesAgentOnly(input)));
 if (input.agentServerId && tryAgent) {
   const { executeAgentCommand } = await import("./agent-transport");
   const result = await executeAgentCommand({
     serverId: input.agentServerId, expectedIdentity: input.expectedIdentity, command: input.command, timeoutMs: input.timeout ?? 120_000, signal: input.signal,
   });
   input.signal?.throwIfAborted();
   if (result) return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
   // Only null proves the Agent never took this job. A nonzero result or a lost
   // acknowledgement must never execute the operation a second time over SSH.
   if (usesAgentOnly(input)) throw new BusinessError(t("backend.server.agentOfflineNoFallback"));
 }
 // The Agent enqueue transaction already fences transfers. Direct SSH has no
 // job row: take the transfer lock for this command (including SSH fallback)
 // so its last ownership check remains valid until the remote command ends.
 if (!input.expectedIdentity) return executeSshCommand(input, tryAgent);
 const { withServerLifecycleLock } = await import("./lifecycle-lock");
 return withServerLifecycleLock(input.expectedIdentity.serverId, () => {
   input.signal?.throwIfAborted();
   return executeSshCommand(input, tryAgent);
 });
}
