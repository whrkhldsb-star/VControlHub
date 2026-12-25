/**
 * A PowerShell script for a Windows server: a command whose first line is `#!powershell`, as Ansible's modules begin.
 * Whatever takes a command takes one, and it is stored, judged and shown as it was written: several lines, no quoting
 * for cmd.exe. Only what the Agent is given is encoded.
 *
 * Browser-safe: the command box says which kind of command it holds.
 */
import { decodePowerShellProgram, encodePowerShellProgram, typedCommand } from "./template-command";

export const POWERSHELL_FIRST_LINE = "#!powershell";
const FIRST_LINE = /^\s*#!\s*powershell(?:\.exe)?[ \t]*(?:\r?\n|$)/i;

/** The script below its first line; null for every other command. */
export function powerShellScript(command: string): string | null {
  const first = FIRST_LINE.exec(command);
  return first && command.slice(first[0].length);
}

/** What the Agent of a Windows server is given to start for a command. */
export function windowsAgentCommand(command: string): string {
  const script = powerShellScript(command);
  return script === null ? command : encodePowerShellProgram(script);
}

/** A filed command as a person writes it in the command box: what the platform encoded itself is a script there. */
export function commandToWriteAgain(command: string): string {
  const program = decodePowerShellProgram(command);
  return program === null ? typedCommand(command) : `${POWERSHELL_FIRST_LINE}\n${program}`;
}
