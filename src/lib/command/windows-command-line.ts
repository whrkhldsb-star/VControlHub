import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { powerShellScript, windowsAgentCommand } from "./powershell-script";
import { LONGEST_ENCODED_PROGRAM, WINDOWS_LINE_LIMIT } from "./template-command";

/** What a native Agent that starts a longer PowerShell program than a command line holds says of itself. */
const LONG_POWERSHELL = "long-powershell";

/** What of a server decides which commands it can run. */
export type CommandTargetSystem = { operatingSystem?: string | null; agentCapabilities?: readonly string[] | null };

const isWindows = (target: CommandTargetSystem) => target.operatingSystem?.toUpperCase() === "WINDOWS";

/**
 * Why one of these servers would not run the whole command, as a sentence for its author; null when each would.
 *
 * Both Windows Agents start a command with `cmd.exe /c`. It stops reading at the first line break: what follows never
 * runs, and the command still ends with the exit code of its first line. And it refuses a line of more than 8,191
 * characters. A PowerShell script (`#!powershell`) has neither limit, but an Agent from before "long-powershell" gets
 * it on such a line.
 */
export function commandRefusal(command: string, targets: readonly CommandTargetSystem[]): string | null {
  const windows = targets.filter(isWindows);
  const script = powerShellScript(command);
  if (script !== null) {
    if (!script.trim()) return t("backend.command.powershellEmpty");
    if (windows.length < targets.length) return t("backend.command.powershellNeedsWindows");
    const tooLong = windowsAgentCommand(command).length > WINDOWS_LINE_LIMIT;
    return tooLong && windows.some((target) => !target.agentCapabilities?.includes(LONG_POWERSHELL))
      ? t("backend.command.powershellTooLong", { limit: LONGEST_ENCODED_PROGRAM, length: script.length })
      : null;
  }
  if (windows.length === 0) return null;
  const line = command.trim();
  if (/[\r\n]/.test(line)) return t("backend.command.windowsOneLine");
  return line.length > WINDOWS_LINE_LIMIT ? t("backend.command.windowsTooLong", { limit: WINDOWS_LINE_LIMIT, length: line.length }) : null;
}

/** The same for a command that waits: for its time, or for a person to confirm it. Its author is still there to correct it. */
export async function refusalOnServers(command: string, serverIds: string[]): Promise<string | null> {
  // Few commands have several lines or are that long, and only those need to know what the servers run.
  if (powerShellScript(command) === null && commandRefusal(command, [{ operatingSystem: "WINDOWS" }]) === null) return null;
  return commandRefusal(command, await prisma.server.findMany({
    where: { id: { in: serverIds } }, select: { operatingSystem: true, agentCapabilities: true },
  }));
}

export async function assertRunsOnServers(command: string, serverIds: string[]): Promise<void> {
  const refusal = await refusalOnServers(command, serverIds);
  if (refusal) throw new ValidationError(refusal);
}
