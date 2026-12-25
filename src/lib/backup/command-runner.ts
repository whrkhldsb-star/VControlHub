import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "@/lib/config/env";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";

/** What scripts/backup.mjs says last is why it ended (scripts/lib/backup-common.mjs, makeLogger). It comes first here. */
function reasonFirst(printed: string): string {
  const last = printed.lastIndexOf("[backup] ");
  if (last < 0) return printed.trim();
  return `${printed.slice(last + "[backup] ".length).trim()}\n${printed.slice(0, last)}`.trim();
}

/**
 * Runs scripts/backup.mjs with these arguments and waits for it, for BACKUP_COMMAND_TIMEOUT_MINUTES (120 by default).
 * It starts with the Node this process runs on. The error of a failure is a sentence for the record: not which command
 * failed, which is always this one.
 */
export async function runBackupCommand(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<void> {
  const timeout = config.backup.commandTimeoutMs;
  try {
    await promisify(execFile)(process.execPath, args, { ...options, timeout, maxBuffer: 1024 * 1024 });
  } catch (error) {
    if (options.signal?.aborted || !(error instanceof Error)) throw error;
    const { killed, stderr } = error as Error & { killed?: boolean; stderr?: string };
    const reason = killed
      ? encodeStructuredMessage({ code: "backend.stored.backupTimeout", params: { minutes: Math.round(timeout / 60_000) } })
      : reasonFirst(stderr ?? "");
    throw reason ? new Error(reason, { cause: error }) : error;
  }
}
