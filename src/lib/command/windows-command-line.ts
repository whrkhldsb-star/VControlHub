import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";

/**
 * Both Windows Agents start a command with `cmd.exe /c`, which stops reading at the first line break: what follows
 * never runs, and the command still ends with the exit code of its first line. Such a command is refused instead.
 */
export function losesLinesOnWindows(command: string, operatingSystems: Array<string | null | undefined>): boolean {
	return /[\r\n]/.test(command.trim()) && operatingSystems.some((system) => system?.toUpperCase() === "WINDOWS");
}

/** The same refusal for a command that is saved to run later, while its author is still there to correct it. */
export async function assertWholeOnWindows(command: string, serverIds: string[]): Promise<void> {
	// Few saved commands have several lines, and only those need to know what the servers run.
	if (!losesLinesOnWindows(command, ["WINDOWS"])) return;
	const windows = await prisma.server.count({ where: { id: { in: serverIds }, operatingSystem: "WINDOWS" } });
	if (windows > 0) throw new ValidationError(t("backend.command.windowsOneLine"));
}
