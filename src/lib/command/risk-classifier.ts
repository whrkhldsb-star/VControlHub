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
import { parseShellChain } from "./posix-shell";
import { maxRiskLevel, type CommandRiskLevel } from "./risk-level";
import { commandMentionsSensitivePath, isSensitiveRemotePath } from "./sensitive-paths";
import { isPowerShellReadProgram } from "./windows-powershell-read";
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

/** Raw (quote-blind) chain / substitution syntax: what a Windows command line is still refused for. */
function hasCommandSubstitutionOrChain(command: string): boolean {
  const stripped = stripBenignNullRedirects(command);
  return /\$\(|`|[<>]\(|;|&&|\|\||&|\n/.test(stripped);
}

/** Quoted text and escaped characters of a POSIX command: an operator in there is text. */
const QUOTED = /\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g;

/**
 * Paths under the pseudo-filesystems that hold no secret: devices with nothing to read or overwrite (`</dev/null`,
 * `if=/dev/zero`), the names of disks, kernel attributes, and what `ps` shows of a process.
 */
const PLAIN_SYSTEM_PATHS =
  /\/dev\/(?:null|zero|full|u?random|std(?:in|out|err)|tty)(?![\w./-])|\/dev\/disk(?:\/by-[a-z]+)?\/?(?![\w./-])|\/sys(?:\/(?!\.\.)[\w.:@*-]+)*\/?|\/proc\/(?:self|\d+)\/(?:status|stat|statm|limits|io|cmdline|comm|sched|cgroup|mounts|mountinfo|net\/\w+|oom_\w+|task|fd)\/?(?![\w./-])/g;
/** What another host serves is no file of this one. */
const WEB_ADDRESS = /\bhttps?:\/\/[^\s'"`;|<>()]+/gi;
/** Tools that look after a disk are given its device, and print none of its contents. */
const DISK_CARE =
  /(?:^|[\s;&|(/])(?:fdisk|sfdisk|gdisk|parted|lsblk|blkid|smartctl|hdparm|mount|umount|findmnt|df|swapon|swapoff|growpart|resize2fs|xfs_growfs|e2fsck|fsck(?:\.\w+)?|tune2fs|pvresize|vgextend|lvextend|lvresize|nvme|udevadm|iostat)\s[^;&|\n]*/g;
/** The addresses where a cloud host hands out its own credentials. */
const CLOUD_CREDENTIALS = /(?:169\.254\.169\.254|metadata\.google\.internal|100\.100\.100\.200)\S*(?:credential|token|identity|user-?data)/i;

function readsSecret(command: string, operatingSystem: string): boolean {
  if (CLOUD_CREDENTIALS.test(command)) return true;
  const text = command.replace(WEB_ADDRESS, " ").replace(PLAIN_SYSTEM_PATHS, " ").replace(DISK_CARE, (part) => part.replace(/\/dev\/[\w/-]+/g, " "));
  if (commandMentionsSensitivePath(text, operatingSystem)) return true;
  // `cd /etc && cat shadow` names the file in two parts.
  const entered = /(?:^|[;&|\n("])[ \t]*(?:cd|pushd|Set-Location)\s+(?:\/d\s+)?["']?([^\s"';&|]+)["']?([\s\S]*)/i.exec(text);
  return entered !== null &&
    entered[2]!.split(/[\s;&|'"]+/).some((name) => /^[^-/\\]/.test(name) && isSensitiveRemotePath(`${entered[1]}/${name}`, operatingSystem));
}

/** What a command does besides reading: the text the rules look at, and the reasons that go with it. */
type Work = { acting: string; reasons: string[] };

/** A stage that hands on the text it is given, changed or not, and runs none of it. */
const RESHAPES_TEXT = /^\s*(?:sudo\s+)?(?:sed|[gm]?awk|less|more|gzip)\s/;

/** The lines of a here-document are what its command is fed, not commands of their own. */
function withoutHereDocuments(command: string): { commands: string; documents: string[] } {
  const lines = command.split("\n");
  const lastLine = new Map(lines.map((line, index) => [line.trim(), index]));
  const commands: string[] = [];
  const documents: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    commands.push(lines[i]!);
    for (const [, , delimiter] of lines[i]!.matchAll(/(?<!<)<<-?\s*(["']?)([\w.-]+)\1/g)) {
      if ((lastLine.get(delimiter!) ?? -1) <= i) break;
      const end = lines.findIndex((line, index) => index > i && line.trim() === delimiter);
      documents.push(...lines.slice(i + 1, end));
      i = end;
    }
  }
  return { commands: commands.join("\n"), documents };
}

function posixWork(command: string): Work {
  const { commands, documents } = withoutHereDocuments(command);
  const chain = parseShellChain(stripBenignNullRedirects(commands));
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

function windowsWork(command: string): Work {
  const reads = isPowerShellReadProgram(command) || (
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

export function classifyCommandRisk(
  rawCommand: string,
  operatingSystem: string = "LINUX",
): CommandRiskAssessment {
  const command = rawCommand.trim();
  if (!command) {
    return { level: "high", reasons: ["high.empty_command"], denylisted: false, sensitivePath: false, version: COMMAND_RISK_CLASSIFIER_VERSION };
  }
  const work = operatingSystem.toUpperCase() === "WINDOWS" ? windowsWork(command) : posixWork(command);
  const text = commandText(work.acting, operatingSystem);
  const denied = CRITICAL_DENYLIST_RULES.filter((rule) => rule.test(text)).map((rule) => rule.reason);
  const sensitivePath = readsSecret(command, operatingSystem);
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
