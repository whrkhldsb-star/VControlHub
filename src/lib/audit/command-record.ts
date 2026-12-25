/**
 * What the audit log keeps of a submitted command, so that it answers "who ran what, where" on its own line: the
 * command's risk, the servers by name and the start of the command, masked like its output. Readers who may not
 * read a command's body do not see that start (redactHiddenCommandTitles).
 */
import type { AuditSeverity } from "@prisma/client";

import { prisma } from "@/lib/db";

/** How many characters of a command its audit record keeps. */
export const AUDIT_COMMAND_EXCERPT_CHARS = 120;

/** The start of a command as its record keeps it: already masked, cut between characters, "…" where it was cut. */
export function commandExcerpt(masked: string, max = AUDIT_COMMAND_EXCERPT_CHARS): string {
  const characters = Array.from(masked.trim());
  return characters.length <= max ? characters.join("") : `${characters.slice(0, max).join("")}…`;
}

/** A command's record is as grave as the command: high risk is a warning, critical risk is critical. */
export function commandRecordSeverity(riskLevel: string | null | undefined): AuditSeverity {
  if (riskLevel === "critical") return "CRITICAL";
  return riskLevel === "high" ? "WARNING" : "INFO";
}

/** The names of the servers a command runs on, in its order; a server gone since is left out. */
export async function auditTargetNames(serverIds: readonly string[]): Promise<string[]> {
  if (serverIds.length === 0) return [];
  const rows = await prisma.server.findMany({ where: { id: { in: [...serverIds] } }, select: { id: true, name: true } });
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return serverIds.flatMap((id) => names.get(id) ?? []);
}
