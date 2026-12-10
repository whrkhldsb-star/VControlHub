/**
 * The explicit acknowledgement some approvals take on top of the approval itself.
 *
 * Pure (no database, no session): the approvals service, the batch action and the deployment launcher all ask the
 * same question of the same command, so the page and the server cannot disagree about which requests need it.
 */
import { classifyCommandRiskForTargets } from "./risk-classifier";

/**
 * Why approving a request takes an acknowledgement: it rewrites a protected configuration file, or its command is
 * denylisted or critical-risk.
 */
export type CommandRiskAckKind = "protected_config" | "denylisted" | "critical";

/**
 * The acknowledgement a command's own risk calls for, or null when a plain approval is enough. The stored level is
 * what the request was filed with; the command is classified again against its targets' operating systems, so a
 * request filed under an older classifier (or with no level recorded) is not approved as if it were routine.
 * `denylisted` is not stored on a request at all.
 */
export function commandRiskAckKind(
  request: { riskLevel?: string | null; command: string },
  operatingSystems: readonly (string | null | undefined)[],
): Exclude<CommandRiskAckKind, "protected_config"> | null {
  const stored = String(request.riskLevel ?? "").toLowerCase() === "critical";
  // A row without its command text (a partial read) is judged by what was recorded for it.
  if (typeof request.command !== "string" || !request.command.trim()) return stored ? "critical" : null;
  const live = classifyCommandRiskForTargets(request.command, operatingSystems);
  if (live?.denylisted) return "denylisted";
  if (stored || live?.level === "critical") return "critical";
  return null;
}
