import type { Client, SFTPWrapper } from "ssh2";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { shellQuote } from "@/lib/shell-quote";
import type { AgentCommand } from "./agent-transport";
import type { SshConnectionParams } from "./client-connection";
import { openSftpChannel, sftpDeadline } from "./sftp-operations";
import { AgentOfflineError } from "./refusals";

/** A file operation requires a successful Agent result. */
export async function execAgentOnly(
  input: SshConnectionParams & Pick<AgentCommand, "redactCommandWhenDone">, command: string, timeoutMs = 60_000, signal = input.signal,
) {
  signal?.throwIfAborted();
  if (!input.agentServerId) throw new BusinessError(t("backend.server.agentIdentityMissing"));
  const { executeAgentCommand } = await import("./agent-transport");
  const result = await executeAgentCommand({
    serverId: input.agentServerId, command, timeoutMs, signal, expectedIdentity: input.expectedIdentity, redactCommandWhenDone: input.redactCommandWhenDone,
  });
  if (!result) throw new AgentOfflineError();
  if (result.exitCode !== 0) {
    throw new BusinessError(result.stderr || result.stdout || t("backend.server.agentCommandFailed", { code: result.exitCode }));
  }
  return result;
}

export function pythonCommand(source: string, args: string[]) {
  const encoded = Buffer.from(source).toString("base64");
  return `python3 -c "$(printf %s ${shellQuote(encoded)} | base64 -d)" ${args.map(shellQuote).join(" ")}`;
}

export async function withSftpChannel<T>(
  client: Client, operation: (sftp: SFTPWrapper, progress: () => void) => Promise<T>,
  signal?: AbortSignal, timeoutMs?: number,
): Promise<T> {
  signal?.throwIfAborted();
  const sftp = await openSftpChannel(client, signal).catch(error => {
    // A subsystem request without a channel has no independent close handle.
    client.end();
    throw error;
  });
  try {
    return await sftpDeadline(progress => operation(sftp, progress), signal, timeoutMs);
  } finally {
    sftp.end();
  }
}
