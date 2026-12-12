import type { Client, SFTPWrapper } from "ssh2";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { shellQuote } from "@/lib/shell-quote";
import type { SshConnectionParams } from "./client-connection";
import { sftpDeadline, sftpRequest } from "./sftp-operations";

/** A file operation requires a successful Agent result. */
export async function execAgentOnly(input: SshConnectionParams, command: string, timeoutMs = 60_000, signal = input.signal) {
  signal?.throwIfAborted();
  if (!input.agentServerId) throw new BusinessError(t("backend.server.agentIdentityMissing"));
  const { executeAgentCommand } = await import("./agent-transport");
  const result = await executeAgentCommand({ serverId: input.agentServerId, command, timeoutMs, signal, expectedIdentity: input.expectedIdentity });
  if (!result) throw new BusinessError(t("backend.server.agentOfflineNoFallback"));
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
  let closed = false;
  let channel: SFTPWrapper | undefined;
  try {
    signal?.throwIfAborted();
    const opening = () => sftpRequest<SFTPWrapper>(done => client.sftp((err, sftp) => {
      if (!err && closed) { sftp.end(); return; }
      channel = sftp;
      done(err, sftp);
    }));
    const sftp = await sftpDeadline(opening, signal).catch(error => {
      // A subsystem request that never produced a channel has no independent
      // close handle. Retire its transport so it cannot strand a pool slot.
      if (!channel) client.end();
      throw error;
    });
    return await sftpDeadline(progress => operation(sftp, progress), signal, timeoutMs);
  } finally {
    closed = true;
    channel?.end();
  }
}
