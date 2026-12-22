/**
 * Deterministic server-side command risk classifier.
 *
 * Used by POST /api/commands, POST /api/commands/preview, AI hosted actions
 * (AUTO / FULL_AUTO / inline confirm), and deployment approval evaluation.
 *
 * Design principles:
 * - Pure, synchronous, zero I/O.
 * - Can only elevate risk; anything unparseable or unrecognized is classified
 *   at least "high" (never silently "low").
 * - `denylisted: true` marks catastrophic / destructive / remote-code-pipe
 *   commands that NEVER auto-execute even under FULL_AUTO.
 * - Remember: pattern classification is a change-control guardrail, NOT a
 *   security boundary (RBAC + tenant scope + live execution authz remain the
 *   authoritative boundary).
 */
import { classifySingleSegment } from "./posix-segment-risk";
import { parseShellChain } from "./posix-shell";
import { CRITICAL_DENYLIST_RULES, HIGH_RISK_RULES, isHighOrCriticalRisk, maxRiskLevel, type CommandRiskLevel } from "./risk-rules";
import { commandMentionsSensitivePath } from "./sensitive-paths";
import { isPowerShellReadProgram } from "./windows-powershell-read";
import { hasWindowsChainOrPipe, isSafeWindowsReadOnlyCommand } from "./windows-read-only";

export { parseShellChain, type ShellChain } from "./posix-shell";
export { isHighOrCriticalRisk, maxRiskLevel, type CommandRiskLevel } from "./risk-rules";

export const COMMAND_RISK_CLASSIFIER_VERSION = "r19.v5";

export interface CommandRiskAssessment {
  level: CommandRiskLevel;
  reasons: string[];
  denylisted: boolean;
  sensitivePath: boolean;
  version: string;
}

/**
 * Remove benign redirections before checking for output redirections: stderr to /dev/null or to stdout, and
 * stdout (or both) discarded to exactly /dev/null (`>/dev/null`, `&>/dev/null`). The target must end there: a
 * longer path that merely starts with /dev/null is still a write.
 */
function stripBenignNullRedirects(command: string): string {
  return command
    .replace(/\b2\s*>\s*\/dev\/null\b/g, " ")
    .replace(/\b2\s*>&\s*1\b/g, " ")
    .replace(/&>\s*\/dev\/null(?=\s|$|[;&|)])/g, " ")
    .replace(/(?<![\w>&])1?>\s*\/dev\/null(?=\s|$|[;&|)])/g, " ");
}

function hasWriteRedirection(command: string): boolean {
  const stripped = stripBenignNullRedirects(command);
  return /(?:^|[^0-9])(?:>>?|<<|<>\s*|&>>?)\s*\S/.test(stripped);
}

/** `-o /dev/null` / `--output /dev/null` / `--output=/dev/null`: an output that is thrown away. */
const DISCARDED_OUTPUT_FLAG = /(^|\s)(?:-o|--output)(?:\s+|=)\/dev\/null(?=\s|$|[;&|)])/g;

/** Raw (quote-blind) chain / substitution syntax: what a Windows command line is still refused for. */
function hasCommandSubstitutionOrChain(command: string): boolean {
  const stripped = stripBenignNullRedirects(command);
  return /\$\(|`|[<>]\(|;|&&|\|\||&|\n/.test(stripped);
}

function elevateOneLevel(level: CommandRiskLevel): CommandRiskLevel {
  if (level === "low") return "medium";
  if (level === "medium") return "high";
  return level;
}

export function classifyCommandRisk(
  rawCommand: string,
  operatingSystem: string = "LINUX",
): CommandRiskAssessment {
  const command = rawCommand.trim();
  const reasons = new Set<string>();
  let denylisted = false;
  let level: CommandRiskLevel = "low";

  if (!command) {
    return {
      level: "high",
      reasons: ["high.empty_command"],
      denylisted: false,
      sensitivePath: false,
      version: COMMAND_RISK_CLASSIFIER_VERSION,
    };
  }

  // 1. Critical denylist (always checked first, across all OSes)
  for (const rule of CRITICAL_DENYLIST_RULES) {
    if (rule.test(command)) {
      denylisted = true;
      level = "critical";
      reasons.add(rule.reason);
    }
  }

  // 2. Sensitive path references (strip benign 2>/dev/null and 2>&1 first, and an output discarded with
  //    `-o /dev/null`: the null device is not a path anything can be read from or written to)
  const sensitivePath = commandMentionsSensitivePath(stripBenignNullRedirects(command).replace(DISCARDED_OUTPUT_FLAG, "$1"), operatingSystem);
  if (sensitivePath) {
    level = maxRiskLevel(level, "high");
    reasons.add("high.sensitive_path");
  }

  // 3. Windows classification
  if (operatingSystem.toUpperCase() === "WINDOWS") {
    const isSafeWinRead = isPowerShellReadProgram(command) || (
      !hasWindowsChainOrPipe(command) &&
      !hasCommandSubstitutionOrChain(command) &&
      !hasWriteRedirection(command) &&
      isSafeWindowsReadOnlyCommand(command));
    if (isSafeWinRead) {
      reasons.add("low.windows_readonly");
    } else {
      level = maxRiskLevel(level, "high");
      reasons.add("high.windows_non_readonly");
    }
    return {
      level,
      reasons: [...reasons],
      denylisted,
      sensitivePath,
      version: COMMAND_RISK_CLASSIFIER_VERSION,
    };
  }

  // 4. High-risk pattern rules
  for (const rule of HIGH_RISK_RULES) {
    if (rule.test(command)) {
      level = maxRiskLevel(level, "high");
      reasons.add(rule.reason);
    }
  }

  // 5. Write redirections & heredocs (ignoring benign 2>/dev/null and 2>&1)
  if (hasWriteRedirection(command)) {
    level = maxRiskLevel(level, "high");
    reasons.add("high.write_redirection");
  }

  // 6. Command or process substitution, backticks and background jobs can run anything: always high. A chain of
  //    statements (`&&`, `||`, `;`, newlines) is judged statement by statement below instead: `df -h && free -m`
  //    is as read-only as its parts, and an operator inside quotes is text, not a chain.
  const chain = parseShellChain(stripBenignNullRedirects(command));
  if (chain.unsafe || chain.malformed) {
    level = maxRiskLevel(level, "high");
    reasons.add("high.command_chaining");
  }

  // 7. Statement and pipeline inspection: read-only commands stay low however they are chained or piped; an
  //    unknown binary, a mutation or sudo elevates the whole command.
  const pipeSegments = chain.statements.flat();
  let anySudo = false;
  let chainedHighStatement = false;
  for (const seg of pipeSegments) {
    const segResult = classifySingleSegment(seg);
    if (chain.statements.length > 1 && isHighOrCriticalRisk(segResult.level)) chainedHighStatement = true;
    if (segResult.normalizedText) {
      for (const rule of CRITICAL_DENYLIST_RULES) {
        if (rule.test(segResult.normalizedText)) {
          denylisted = true;
          level = "critical";
          reasons.add(rule.reason);
        }
      }
    }
    level = maxRiskLevel(level, segResult.level);
    if (segResult.level !== "low" || reasons.size === 0) {
      reasons.add(segResult.reason);
    }
    if (segResult.usedSudo) anySudo = true;
  }

  // A chain with a statement that is not read-only keeps the reason a reviewer knows it by.
  if (chainedHighStatement || (chain.statements.length === 0 && !chain.malformed)) {
    level = maxRiskLevel(level, "high");
    reasons.add("high.command_chaining");
  }

  if (anySudo) {
    level = maxRiskLevel(level, elevateOneLevel(level));
    reasons.add("elevated.sudo");
  }

  if (reasons.size === 0) {
    reasons.add("low.readonly_inspect");
  }

  return {
    level,
    reasons: [...reasons],
    denylisted,
    sensitivePath,
    version: COMMAND_RISK_CLASSIFIER_VERSION,
  };
}

/**
 * Evaluate a command across multiple target operating systems and return the
 * highest-risk combined assessment.
 */
export function classifyCommandRiskForTargets(
  command: string,
  operatingSystems: readonly (string | null | undefined)[],
): CommandRiskAssessment {
  const uniqueOs = Array.from(
    new Set(
      operatingSystems.length > 0
        ? operatingSystems.map((os) => (os?.trim() ? os.trim().toUpperCase() : "LINUX"))
        : ["LINUX"],
    ),
  );
  let combined: CommandRiskAssessment | null = null;
  for (const os of uniqueOs) {
    const current = classifyCommandRisk(command, os);
    if (!combined) {
      combined = current;
      continue;
    }
    combined = {
      level: maxRiskLevel(combined.level, current.level),
      reasons: Array.from(new Set([...combined.reasons, ...current.reasons])),
      denylisted: combined.denylisted || current.denylisted,
      sensitivePath: combined.sensitivePath || current.sensitivePath,
      version: COMMAND_RISK_CLASSIFIER_VERSION,
    };
  }
  return combined ?? classifyCommandRisk(command, "LINUX");
}
