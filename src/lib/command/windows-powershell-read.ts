import { WINDOWS_SAFE_CMDLET_RE, leavesWindowsHostOrFiles } from "./windows-read-only";

/**
 * `powershell -NoProfile -Command "…"`, the form the hub asks people and agents to write for a Windows server. The Agent
 * starts it under cmd.exe, where the quotes hand the whole program to PowerShell: a pipe or a semicolon inside them is
 * PowerShell's own. An unquoted program is not matched here, because there cmd.exe would act on them.
 */
const QUOTED_PROGRAM =
  /^(?:powershell|pwsh)(?:\.exe)?(?:[ \t]+-(?:NoProfile|NonInteractive|NoLogo|(?:ExecutionPolicy|ep)[ \t]+(?:Bypass|RemoteSigned|Unrestricted|Restricted|AllSigned|Default)))*[ \t]+-(?:Command|c)[ \t]+"([^"]*)"$/i;

/**
 * Letters, digits and the punctuation of plain arguments. Everything that can hold or start code, expand a variable
 * (PowerShell's or cmd.exe's), redirect or escape is absent, and so are the Unicode dashes and quotes PowerShell reads
 * as its own.
 */
const PLAIN_TEXT = /^[\p{L}\p{N} \t_\-.,:*?\\/'=|;]+$/u;

/** Cmdlets that only select, order, filter or format what the first one read. None takes a script block without `{`. */
const SHAPES_OUTPUT =
  /^(?:Select-Object|Select-String|Sort-Object|Where-Object|Group-Object|Measure-Object|Format-Table|Format-List|Format-Wide|Out-String|ConvertTo-Json|ConvertTo-Csv|Get-ScheduledTaskInfo|select|sort|where|group|measure|ft|fl)(?:\s|$)/i;

/** The program's statements, each as its pipeline stages; null when a quote is left open. */
function pipelines(program: string): string[][] | null {
  const statements: string[][] = [[]];
  let stage = "";
  let quoted = false;
  const endStage = () => { statements.at(-1)!.push(stage.trim()); stage = ""; };
  for (const character of program) {
    if (character === "'") quoted = !quoted;
    if (quoted || (character !== "|" && character !== ";")) { stage += character; continue; }
    endStage();
    if (character === ";") statements.push([]);
  }
  endStage();
  return quoted ? null : statements;
}

/** The program between the quotes of `powershell … -Command "…"`, or null for any other command. */
export function quotedPowerShellProgram(command: string): string | null {
  return QUOTED_PROGRAM.exec(command.trim())?.[1] ?? null;
}

/** Whether a PowerShell program only reads: Get- cmdlets, their output at most shaped. A line break ends a statement. */
export function powerShellOnlyReads(program: string): boolean {
  const text = program.trim().replace(/\r?\n/g, ";");
  if (!PLAIN_TEXT.test(text) || leavesWindowsHostOrFiles(text)) return false;
  // A closing semicolon and a blank line leave empty statements behind.
  const statements = pipelines(text)?.filter((stages) => stages.length > 1 || stages[0] !== "");
  return statements !== undefined && statements.length > 0 && statements.every(([source, ...shapes]) =>
    WINDOWS_SAFE_CMDLET_RE.test(source!) && shapes.every((shape) => SHAPES_OUTPUT.test(shape)));
}
