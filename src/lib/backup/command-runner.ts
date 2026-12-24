import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "@/lib/config/env";

/**
 * Runs scripts/backup.mjs with these arguments and waits for it, for BACKUP_COMMAND_TIMEOUT_MINUTES (120 by default).
 * It starts with the Node this process runs on.
 */
export async function runBackupCommand(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<void> {
	await promisify(execFile)(process.execPath, args, { ...options, timeout: config.backup.commandTimeoutMs, maxBuffer: 1024 * 1024 });
}
