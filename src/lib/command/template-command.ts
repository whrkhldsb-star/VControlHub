/**
 * How a command made from a template travels. The values are data, never shell syntax, so they go beside the program:
 * as positional parameters of `sh -c`, or encoded with the program for a launcher that starts cmd.exe. That is not
 * what a person would type. `readTemplateCommand` gives them the command with its values in place, and gives the risk
 * classifier the same text: a value it does not see where it acts cannot be judged, and an encoded launcher reads
 * like an attempt to hide something.
 *
 * Browser-safe: pages show both forms.
 */
import { shellQuote } from "@/lib/shell-quote";

const POSIX_VALUE = "VCH_DEPLOY_VALUE_";
const WINDOWS_VALUE = "VCH_DEPLOY_ARG_";

/** A name for the values of this template that its own text does not use. */
export function posixValueName(template: string): string {
  let name = POSIX_VALUE;
  while (template.includes(name)) name += "_";
  return name;
}

const posixBinding = (name: string, index: number) => `readonly ${name}${index}="\${${index}}"`;

/** `body` refers to the n-th value as `${<name>n}`. */
export function posixTemplateCommand(body: string, values: readonly string[], name: string): string {
  const program = [...values.map((_, index) => posixBinding(name, index + 1)), body].join("\n");
  return ["sh", "-c", shellQuote(program), "deploy", ...values.map(shellQuote)].join(" ");
}

export const windowsValueReference = (index: number) => `!${WINDOWS_VALUE}${index}!`;

const WINDOWS_START = "powershell.exe -NoProfile -NonInteractive -EncodedCommand ";

/**
 * The command that crosses the outer cmd.exe holds only this fixed launcher and encoded data: even values of several
 * lines travel apart from the program. `data` is base64 of the UTF-8 JSON `{ program, args }`.
 */
function windowsLauncher(data: string): string {
  return [
    "$ErrorActionPreference='Stop'",
    `$d=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json`,
    "$p=New-Object Diagnostics.ProcessStartInfo",
    "$p.FileName=$env:ComSpec",
    "$p.UseShellExecute=$false",
    "$p.Arguments='/d /s /v:on /c \"'+$d.program+'\"'",
    `for($i=0;$i -lt $d.args.Count;$i++){$p.EnvironmentVariables['${WINDOWS_VALUE}'+($i+1)]=$d.args[$i]}`,
    "$c=[Diagnostics.Process]::Start($p)",
    "$c.WaitForExit()",
    "exit $c.ExitCode",
  ].join("\n");
}

/** `program` refers to the n-th value as `windowsValueReference(n)`. */
export function windowsTemplateCommand(program: string, values: readonly string[]): string {
  // Double quotes and the backslashes before them, as native argument parsing reads them.
  const args = values.map((value) => value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&"));
  const data = toBase64(new TextEncoder().encode(JSON.stringify({ program, args })));
  return WINDOWS_START + toBase64(utf16(windowsLauncher(data)));
}

/** UTF-16LE, what `-EncodedCommand` decodes. */
function utf16(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i += 1) bytes.set([text.charCodeAt(i) & 0xff, text.charCodeAt(i) >> 8], i * 2);
  return bytes;
}

/** The longest command a Windows server runs: cmd.exe reads 8,191 characters, the Agent's own words in front among them. */
export const WINDOWS_LINE_LIMIT = 8_100;

const POWERSHELL_START = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ";

/** The longest program that fits on such a line, in round numbers: two bytes a character, four characters for three bytes. */
export const LONGEST_ENCODED_PROGRAM = Math.floor(((WINDOWS_LINE_LIMIT - POWERSHELL_START.length) * 3) / 8 / 100) * 100;

/** A PowerShell program for the Windows Agent, which starts commands under `cmd.exe /c`: encoded, cmd.exe reads none of it. */
export function encodePowerShellProgram(script: string): string {
  return POWERSHELL_START + toBase64(utf16(script));
}

/** Every error stops the line, so its exit code says whether all of it worked. */
const POWERSHELL_PROLOGUE = "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'\n";

/**
 * One PowerShell line the platform built (a service action), filed as an encoded program: the values in it never
 * pass through cmd.exe. `readTemplateCommand` gives the line back as it reads.
 */
export function windowsPowerShellCommand(line: string): string {
  if (/[\r\n]/.test(line)) throw new RangeError("A PowerShell command is one line");
  return encodePowerShellProgram(POWERSHELL_PROLOGUE + line);
}

/**
 * The command a person would have typed for one made from a template: its program with the values in place, quoted
 * where they need it. Null for every other command, and for one that only resembles these forms.
 */
export function readTemplateCommand(command: string): string | null {
  return readPosixTemplateCommand(command) ?? readWindowsTemplateCommand(command);
}

/** Any command as a person would have typed it: what a reader is shown, a person as well as a model. */
export function typedCommand(command: string): string {
  return readTemplateCommand(command) ?? command;
}

const QUOTED = "'((?:[^']|'\\\\'')*)'";
const POSIX_FORM = new RegExp(`^sh -c ${QUOTED} deploy((?: ${QUOTED})+)$`);
const unquote = (quoted: string) => quoted.replaceAll("'\\''", "'");

export function readPosixTemplateCommand(command: string): string | null {
  const form = POSIX_FORM.exec(command);
  if (!form) return null;
  const values = Array.from(form[2]!.matchAll(new RegExp(` ${QUOTED}`, "g")), (match) => unquote(match[1]!));
  const lines = unquote(form[1]!).split("\n");
  const name = /^readonly (VCH_DEPLOY_VALUE_+)1=/.exec(lines[0]!)?.[1];
  if (!name || values.some((_, index) => lines[index] !== posixBinding(name, index + 1))) return null;
  const reference = new RegExp(`'"\\$\\{${name}(\\d+)\\}"'|"\\$\\{${name}(\\d+)\\}"|\\$\\{${name}(\\d+)\\}`, "g");
  return lines.slice(values.length).join("\n").replace(reference, (whole, inSingle?: string, alone?: string, inDouble?: string) => {
    const value = values[Number(inSingle ?? alone ?? inDouble) - 1];
    if (value === undefined) return whole;
    if (inSingle) return value.replaceAll("'", "'\\''");
    if (alone) return /^[\w@%+=:,./-]+$/.test(value) ? value : shellQuote(value);
    return value.replace(/[\\"$`]/g, "\\$&");
  });
}

/** The program of a command `encodePowerShellProgram` made; null for any other. */
export function decodePowerShellProgram(command: string): string | null {
  if (!command.startsWith(POWERSHELL_START)) return null;
  const script = fromBase64(command.slice(POWERSHELL_START.length), "utf-16le");
  return script !== null && encodePowerShellProgram(script) === command ? script : null;
}

/** The line of a command `windowsPowerShellCommand` made, which PowerShell runs as it stands; null for any other. */
export function readWindowsPowerShellLine(command: string): string | null {
  const script = decodePowerShellProgram(command);
  const line = script?.startsWith(POWERSHELL_PROLOGUE) ? script.slice(POWERSHELL_PROLOGUE.length) : null;
  return line && !/[\r\n]/.test(line) ? line : null;
}

export function readWindowsTemplateCommand(command: string): string | null {
  if (command.startsWith(POWERSHELL_START)) return readWindowsPowerShellLine(command);
  if (!command.startsWith(WINDOWS_START)) return null;
  const launcher = fromBase64(command.slice(WINDOWS_START.length), "utf-16le");
  const data = launcher === null ? undefined : /FromBase64String\('([A-Za-z0-9+/=]*)'\)/.exec(launcher)?.[1];
  if (data === undefined || launcher !== windowsLauncher(data)) return null;
  const sent = parseJson(fromBase64(data, "utf-8") ?? "");
  if (!sent || typeof sent.program !== "string" || !Array.isArray(sent.args) || !sent.args.every((arg) => typeof arg === "string")) return null;
  const values = (sent.args as string[]).map((arg) =>
    arg.replace(/\\+$/, (slashes) => slashes.slice(slashes.length / 2)).replace(/(\\*)\\"/g, (_, slashes: string) => `${slashes.slice(slashes.length / 2)}"`));
  return sent.program.replace(new RegExp(`"!${WINDOWS_VALUE}(\\d+)!"|!${WINDOWS_VALUE}(\\d+)!`, "g"), (whole, alone?: string, inside?: string) => {
    const value = values[Number(alone ?? inside) - 1];
    if (value === undefined) return whole;
    return alone && !/^[\w@:.,\\/-]+$/.test(value) ? `"${value}"` : value;
  });
}

function parseJson(text: string): { program?: unknown; args?: unknown } | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

function fromBase64(text: string, encoding: "utf-8" | "utf-16le"): string | null {
  try {
    return new TextDecoder(encoding, { ignoreBOM: true }).decode(Uint8Array.from(atob(text), (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}
