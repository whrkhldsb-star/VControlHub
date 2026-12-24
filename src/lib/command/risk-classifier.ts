/**
 * Deterministic server-side command risk classifier.
 *
 * Used by POST /api/commands, POST /api/commands/preview, AI hosted actions
 * (AUTO / FULL_AUTO / inline confirm), and deployment approval evaluation.
 *
 * Design principles:
 * - Pure, synchronous, zero I/O.
 * - A command nobody recognises is ordinary work (`medium`), never a read (`low`).
 * - `high` and `critical` are what asks a person. They are kept for what cannot be
 *   undone, cuts off the way in, reads a secret or cannot be read beforehand.
 * - `denylisted: true` marks catastrophic / destructive / remote-code-pipe
 *   commands that NEVER auto-execute even under FULL_AUTO.
 * - Remember: pattern classification is a change-control guardrail, NOT a
 *   security boundary (RBAC + tenant scope + live execution authz remain the
 *   authoritative boundary).
 */
import { CHANGE_RULES } from "./change-rules";
import { commandText } from "./command-text";
import { CRITICAL_DENYLIST_RULES, IRREVERSIBLE_RULES } from "./irreversible-rules";
import { classifySingleSegment } from "./posix-segment-risk";
import { parseShellChain, withoutHereDocuments } from "./posix-shell";
import { powerShellScript } from "./powershell-script";
import { maxRiskLevel, type CommandRiskLevel } from "./risk-level";
import { readsSecret } from "./secret-reads";
import { readPosixTemplateCommand, readWindowsPowerShellLine, readWindowsTemplateCommand } from "./template-command";
import { powerShellOnlyReads, quotedPowerShellProgram } from "./windows-powershell-read";
import { hasWindowsChainOrPipe, isSafeWindowsReadOnlyCommand } from "./windows-read-only";

export { parseShellChain, type ShellChain } from "./posix-shell";
export { isHighOrCriticalRisk, maxRiskLevel, type CommandRiskLevel } from "./risk-level";

export const COMMAND_RISK_CLASSIFIER_VERSION = "r20.v1";

export interface CommandRiskAssessment {
  level: CommandRiskLevel;
  /** `<level>.<cause>`, the gravest first. */
  reasons: string[];
  denylisted: boolean;
  sensitivePath: boolean;
  version: string;
}

/**
 * Without the redirections that write nothing: what goes to exactly /dev/null, and one stream sent where another goes
 * (`2>&1`, `>&2`, `3>&-`). A longer path that merely starts with /dev/null is a file. `>|` writes like `>`.
 */
function withoutHarmlessRedirects(command: string): string {
  return command
    .replace(/>\|(?!\|)/g, ">")
    .replace(/(?:(?<!\w)\d+|&)?>>?\s*\/dev\/null(?=\s|$|[;&|)])/g, " ")
    .replace(/(?:(?<!\w)\d+)?[<>]&\s*(?:\d+|-)(?=\s|$|[;&|)])/g, " ");
}

/** Every other one writes, whichever stream it takes: `2>/etc/passwd` empties the file like `>/etc/passwd`. */
function hasWriteRedirection(command: string): boolean {
  return /(?:>|<<)\s*\S/.test(withoutHarmlessRedirects(command));
}

/** Raw (quote-blind) chain / substitution syntax: what a Windows command line is still refused for. */
function hasCommandSubstitutionOrChain(command: string): boolean {
  const stripped = withoutHarmlessRedirects(command);
  return /\$\(|`|[<>]\(|;|&&|\|\||&|\n/.test(stripped);
}

/** Quoted text and escaped characters of a POSIX command: an operator in there is text. */
const QUOTED = /\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g;

/** What a command does besides reading: the text the rules look at, and the reasons that go with it. */
type Work = { acting: string; reasons: string[] };

/** A stage that hands on the text it is given, changed or not, and runs none of it. */
const RESHAPES_TEXT = /^\s*(?:sudo\s+)?(?:sed|[gm]?awk|less|more|gzip)\s/;

function posixWork(command: string): Work {
  const { commands, documents } = withoutHereDocuments(command);
  const chain = parseShellChain(withoutHarmlessRedirects(commands));
  const acting: string[] = [];
  const reasons: string[] = [];
  let read: string | null = null;
  let usedSudo = false;
  for (const pipeline of chain.statements) {
    const stages = pipeline.map((text) => ({ text, ...classifySingleSegment(text) }));
    const changes = stages.filter((stage) => stage.level !== "low");
    usedSudo ||= stages.some((stage) => stage.usedSudo);
    read ??= stages[0]!.reason;
    for (const change of changes) {
      const kinds = change.level === "high" ? [] : CHANGE_RULES.filter((rule) => rule.test(commandText(change.text, "LINUX")));
      reasons.push(...(kinds.length > 0 ? kinds : [change]).map((kind) => kind.reason));
    }
    const whole = pipeline.join("|");
    const writes = hasWriteRedirection(whole.replace(QUOTED, "x"));
    if (writes) reasons.push("medium.write_redirection");
    // A stage that only reads merely mentions the words in its arguments (`last reboot`, `grep shutdown /var/log/syslog`).
    if (writes || changes.some((change) => !RESHAPES_TEXT.test(change.text))) acting.push(whole);
    else acting.push(...changes.map((change) => change.text));
  }
  // Substitution, a background job and a comment can hide a command from the split above, so all of it is looked at.
  const opaque = chain.unsafe || chain.malformed || chain.statements.length === 0;
  if (opaque || (chain.statements.length > 1 && reasons.length > 0)) reasons.push("medium.command_chaining");
  if (reasons.length === 0 && read) reasons.push(read);
  if (usedSudo) reasons.push("elevated.sudo");
  return { acting: opaque ? command : [...acting, ...documents].join("\n"), reasons };
}

function windowsWork(command: string, powerShellProgram: boolean): Work {
  // cmd.exe's reads are no reads in PowerShell, where `sc` writes a file.
  const program = powerShellProgram ? command : quotedPowerShellProgram(command);
  const reads = (program !== null && powerShellOnlyReads(program)) || (
    !powerShellProgram &&
    !hasWindowsChainOrPipe(command) &&
    !hasCommandSubstitutionOrChain(command) &&
    !hasWriteRedirection(command) &&
    isSafeWindowsReadOnlyCommand(command));
  return reads ? { acting: "", reasons: ["low.windows_readonly"] } : { acting: command, reasons: ["medium.windows_non_readonly"] };
}

function levelOfReason(reason: string): CommandRiskLevel {
  const level = reason.slice(0, reason.indexOf("."));
  return level === "elevated" ? "medium" : level as CommandRiskLevel;
}

/** What two readings of one request say together: the graver level, every reason, the gravest first. */
function combine(a: CommandRiskAssessment, b: CommandRiskAssessment): CommandRiskAssessment {
  const rank = (reason: string) => ["critical", "high", "medium", "low"].indexOf(levelOfReason(reason));
  return {
    level: maxRiskLevel(a.level, b.level),
    reasons: Array.from(new Set([...a.reasons, ...b.reasons])).sort((x, y) => rank(x) - rank(y)),
    denylisted: a.denylisted || b.denylisted,
    sensitivePath: a.sensitivePath || b.sensitivePath,
    version: COMMAND_RISK_CLASSIFIER_VERSION,
  };
}

export function classifyCommandRisk(
  rawCommand: string,
  operatingSystem: string = "LINUX",
): CommandRiskAssessment {
  const command = rawCommand.trim();
  if (!command) {
    return { level: "high", reasons: ["high.empty_command"], denylisted: false, sensitivePath: false, version: COMMAND_RISK_CLASSIFIER_VERSION };
  }
  // A command made from a template is judged as it reads with its values in place; the wrapper that keeps them data is
  // the platform's own. A POSIX program can also use its parameters directly ("$@"), so there the text as sent counts too.
  const windows = operatingSystem.toUpperCase() === "WINDOWS";
  const script = windows ? powerShellScript(command) : null;
  if (script !== null) return assess(script.trim(), operatingSystem, true);
  const typed = (windows ? readWindowsTemplateCommand(command) : readPosixTemplateCommand(command))?.trim();
  if (!typed) return assess(command, operatingSystem);
  // A line the platform encoded reaches PowerShell as it stands; the program of a launcher goes through cmd.exe first.
  if (windows) return assess(typed, operatingSystem, readWindowsPowerShellLine(command) !== null);
  return combine(assess(typed, operatingSystem), withoutReason(assess(command, operatingSystem), "medium.shell_or_interpreter_wrapper"));
}

function withoutReason(assessment: CommandRiskAssessment, reason: string): CommandRiskAssessment {
  const reasons = assessment.reasons.filter((item) => item !== reason);
  return { ...assessment, reasons, level: maxRiskLevel(...reasons.map(levelOfReason)) };
}

function assess(command: string, operatingSystem: string, powerShellProgram = false): CommandRiskAssessment {
  const work = operatingSystem.toUpperCase() === "WINDOWS" ? windowsWork(command, powerShellProgram) : posixWork(command);
  const text = commandText(work.acting, operatingSystem);
  const denied = CRITICAL_DENYLIST_RULES.filter((rule) => rule.test(text)).map((rule) => rule.reason);
  const sensitivePath = readsSecret(command, operatingSystem, powerShellProgram);
  const reasons = Array.from(new Set([
    ...denied,
    ...(sensitivePath ? ["high.sensitive_path"] : []),
    ...IRREVERSIBLE_RULES.filter((rule) => rule.test(text)).map((rule) => rule.reason),
    ...work.reasons,
  ]));
  return {
    level: maxRiskLevel(...reasons.map(levelOfReason)),
    reasons,
    denylisted: denied.length > 0,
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
    combined = combined ? combine(combined, current) : current;
  }
  return combined ?? classifyCommandRisk(command, "LINUX");
}
