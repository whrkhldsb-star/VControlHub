/**
 * The services a command stops and leaves stopped, read from its text. A stop typed in the command box, or run by the
 * assistant, an outside agent or a schedule, is as much meant as one pressed on the services page. Only a command that
 * does nothing else counts: a service that stays down after `systemctl stop app && ./deploy.sh`, or after a start that
 * failed, is news. Pure.
 */
import { classifySingleSegment } from "@/lib/command/posix-segment-risk";
import { parseShellChain, tokenizePosixSegment } from "@/lib/command/posix-shell";
import { powerShellScript } from "@/lib/command/powershell-script";
import type { ServiceSystem } from "./types";

/** What is thrown away or shown with the rest changes nothing about what a statement does. */
const HARMLESS_REDIRECTION = /\s*(?:\d?>\s*\/dev\/null|&>\s*\/dev\/null|2>\s*&1)(?=\s|$|[;&|])/g;

/** The units one statement stops, or null for a statement that is no stop. */
function stoppedByStatement(statement: string): string[] | null {
  const words = tokenizePosixSegment(statement.trim())?.map(({ value }) => value) ?? [];
  let at = words[0] === "sudo" ? 1 : 0;
  if (at) while (words[at]?.startsWith("-")) at += words[at] === "-u" ? 2 : 1;
  const program = words[at]?.replace(/^\/(?:usr\/)?s?bin\//, "");
  const rest = words.slice(at + 1);
  if (program === "service") return rest.length === 2 && rest[1] === "stop" ? [rest[0]!] : null;
  if (program !== "systemctl") return null;
  const options = rest.filter((word) => word.startsWith("-"));
  const [verb, ...units] = rest.filter((word) => !word.startsWith("-"));
  // `--user` names a service of the login's own manager; `disable` alone leaves the service running.
  if (options.some((option) => !/^(?:-q|--quiet|--now|--no-block|--no-pager|--system|--)$/.test(option))) return null;
  return verb === "stop" || ((verb === "disable" || verb === "mask") && options.includes("--now")) ? units : null;
}

function stoppedOnLinux(command: string): string[] {
  const chain = parseShellChain(command.replace(HARMLESS_REDIRECTION, " "));
  if (chain.unsafe || chain.malformed) return [];
  const stopped: string[] = [];
  for (const pipeline of chain.statements) {
    const units = pipeline.length === 1 ? stoppedByStatement(pipeline[0]!) : null;
    if (units) stopped.push(...units);
    // A look at the result is no other work.
    else if (!pipeline.every((segment) => classifySingleSegment(segment).level === "low")) return [];
  }
  return stopped.map((unit) => (/\.[a-z]+$/.test(unit) ? unit : `${unit}.service`));
}

/** One line of PowerShell or cmd: `Stop-Service -Name 'W3SVC' -Force`, `net stop W3SVC`, `sc.exe stop W3SVC`. */
const WINDOWS_STOP = /^(?:(?:powershell|pwsh)(?:\.exe)?\s+(?:-(?:NoProfile|NonInteractive|NoLogo|ExecutionPolicy\s+\w+)\s+)*(?:-Command\s+)?["']?\s*)?(?:Stop-Service\s+(?:-Force\s+)?(?:-Name\s+)?|net1?(?:\.exe)?\s+stop\s+|sc(?:\.exe)?\s+stop\s+)(["']?)([\w.$ ()-]{1,256}?)\1(?:\s+(?:-Force|-PassThru|-NoWait|\/y))*\s*["']?\s*$/i;

/** By the names the services list has: `<unit>.service` on Linux, the service name as it was typed on Windows. */
export function servicesStoppedBy(command: string, system: ServiceSystem): string[] {
  if (system === "systemd") return stoppedOnLinux(command.trim());
  const name = WINDOWS_STOP.exec((powerShellScript(command) ?? command).trim())?.[2]?.trim();
  return name ? [name] : [];
}

/** Whether the command stops this service and does nothing else. Windows takes a name in any case. */
export function commandStops(command: string, system: ServiceSystem, name: string): boolean {
  const stopped = servicesStoppedBy(command, system);
  return system === "windows" ? stopped.some((one) => one.toLowerCase() === name.toLowerCase()) : stopped.includes(name);
}
