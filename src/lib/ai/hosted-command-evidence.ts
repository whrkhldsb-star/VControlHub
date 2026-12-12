import { createHash } from "node:crypto";
import { maxRiskLevel, type CommandRiskLevel } from "@/lib/command/risk-classifier";
import { isProtectedConfigAction } from "./config-write-policy";

/** Risk floor a config change carries beyond its classified command (protected files are critical). */
export function configRiskFloor(actionType: string, params: Record<string, unknown>, risk: CommandRiskLevel): CommandRiskLevel {
  return isProtectedConfigAction(actionType, params) ? maxRiskLevel(risk, "critical") : risk;
}

export function withProtectedReason(actionType: string, params: Record<string, unknown>, reasons: readonly string[]): string[] {
  if (!isProtectedConfigAction(actionType, params) || reasons.includes("high.sensitive_path")) return [...reasons];
  return [...reasons, "high.sensitive_path"];
}

export function commandDigest(command: string) {
  return {
    commandSha256: createHash("sha256").update(command).digest("hex"),
    commandLength: command.length,
  };
}
