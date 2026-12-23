/**
 * What of a PowerShell program names a file, for the sensitive-path matcher. The member names (`$_.Key`, `$cert.Pem`,
 * `(Get-Item x).Key`) do not: what follows a value after a dot is a property or a method of it. A word before a closing
 * bracket (`(Get-Content C:\x.key)[0]`) and a file read as a variable (`${C:\x.key}`) do, and are set apart.
 *
 * Only text that reaches PowerShell as it stands is read this way: the program of `powershell -Command "…"`, which
 * cmd.exe hands on whole, and a line the platform encoded. Everywhere else `$f.key` stays what cmd.exe or a POSIX shell
 * makes of it, a file name. In PowerShell too, a value is only one where a word begins: inside a string it expands
 * (`"$name.key"`) and in a bare argument (`abc$name.key`) the variable is put in and what follows it is text. What the
 * scan cannot follow (a comment, a here-string, quotation marks it does not know, brackets that do not close) leaves
 * the program as it was.
 */
import { quotedPowerShellProgram } from "./windows-powershell-read";

/** After these a word begins and at them one ends, in the arguments of a command as in an expression. */
const ENDS_WORD = new Set([" ", "\t", "\r", "\n", ";", ",", "|", "&"]);
/** The curly quotation marks, which PowerShell takes for quotes as well. */
const CURLY_QUOTES = /[\u2018-\u201e]/;
const MAX_DEPTH = 64;

/** `${C:\x.key}` is what the file holds, in a string as well. */
const FILE_AS_VARIABLE = /^[a-z]\w*:[\\/]/i;

/** A stretch of the program that a space takes the place of; an empty one only sets apart what stands beside it. */
type Range = [start: number, end: number];

/** The member names of a program and the borders of the paths in it, or null where the program cannot be followed. */
function spaces(program: string): Range[] | null {
  const found: Range[] = [];
  let i = 0;
  let depth = 0;

  /** A string in single quotes, `''` standing for one. */
  function literal(): boolean {
    for (i += 1; i < program.length; i += 1) {
      if (program[i] !== "'") continue;
      if (program[i + 1] !== "'") {
        i += 1;
        return true;
      }
      i += 1;
    }
    return false;
  }

  /** A string in double quotes. Its members stay text, also those of the code in its `$( )`. */
  function expandable(): boolean {
    for (i += 1; i < program.length; ) {
      const c = program[i];
      if (c === "`" || (c === '"' && program[i + 1] === '"')) i += 2;
      else if (c === '"') {
        i += 1;
        return true;
      } else if (c === "$" && program[i + 1] === "(") {
        i += 1;
        if (!group(")", false)) return false;
      } else if (c === "$" && program[i + 1] === "{") {
        // Where a quote inside the braces ends the string is not worth knowing.
        const start = i + 2;
        for (i = start; i < program.length && program[i] !== "}"; i += 1) if (program[i] === '"' || program[i] === "`") return false;
        file(start, i);
        i += 1;
      } else i += 1;
    }
    return false;
  }

  /** The name between the braces of a variable, when it is a file's. */
  function file(start: number, end: number) {
    if (FILE_AS_VARIABLE.test(program.slice(start, end))) found.push([start, start], [end, end]);
  }

  /** The bracket at `i`, what it holds and the one that closes it. */
  function group(close: string, record: boolean): boolean {
    if (++depth > MAX_DEPTH) return false;
    i += 1;
    const closed = code(close, record) && program[i] === close;
    if (closed) {
      if (record) found.push([i, i]);
      i += 1;
    }
    depth -= 1;
    return closed;
  }

  /** What follows a value: member names, indexes and calls. They count when the word ends with them. */
  function members(close: string | null, record: boolean): boolean {
    const names: Range[] = [];
    for (;;) {
      if (program[i] === "." && /[A-Za-z_]/.test(program[i + 1] ?? "")) {
        const start = i;
        for (i += 2; /\w/.test(program[i] ?? ""); i += 1);
        names.push([start, i]);
        if (program[i] === "(" && !group(")", record)) return false;
      } else if (program[i] === "[") {
        if (!group("]", record)) return false;
      } else break;
    }
    const next = program[i];
    if (record && (next === undefined || ENDS_WORD.has(next) || next === ")" || next === "}" || (next === "]" && close === "]"))) {
      for (const name of names) found.push(name);
    }
    return true;
  }

  /** A variable at `i`; at the start of a word, with the members that follow it. */
  function variable(close: string | null, record: boolean, startsWord: boolean): boolean {
    const next = program[i + 1];
    if (next === "{") {
      const start = i + 2;
      for (i = start; i < program.length && program[i] !== "}"; i += program[i] === "`" ? 2 : 1);
      if (i >= program.length) return false;
      file(start, i);
      i += 1;
    } else if (next === "$" || next === "^") i += 2;
    else if (next !== undefined && /[\w?:]/.test(next)) for (i += 2; /[\w?:]/.test(program[i] ?? ""); i += 1);
    else {
      i += 1;
      return true;
    }
    return !startsWord || members(close, record);
  }

  /** Code up to `close`, which is left at `i`, or to the end of the program. */
  function code(close: string | null, record: boolean): boolean {
    let wordStart = true;
    while (i < program.length) {
      const c = program[i]!;
      const next = program[i + 1];
      if (c === close) return true;
      if (c === ")" || c === "}" || c === "#" || (c === "@" && (next === "'" || next === '"'))) return false;
      const startsWord = wordStart;
      wordStart = false;
      if (c === "`") i += 2;
      else if (c === "'") {
        if (!literal()) return false;
      } else if (c === '"') {
        if (!expandable()) return false;
      } else if (c === "{" || (c === "@" && next === "{")) {
        if (c === "@") i += 1;
        if (!group("}", record)) return false;
      } else if (c === "(" || ((c === "$" || c === "@") && next === "(")) {
        // `(…)`, `$(…)` and `@(…)` hold a value whose members may follow.
        if (c !== "(") i += 1;
        if (!group(")", record) || (startsWord && !members(close, record))) return false;
      } else if (c === "$") {
        if (!variable(close, record, startsWord)) return false;
      } else {
        wordStart = ENDS_WORD.has(c);
        i += 1;
      }
    }
    return close === null;
  }

  return code(null, true) ? found : null;
}

/** The program with its paths standing alone and a space where each member name was. */
function withoutMemberNames(program: string): string | null {
  const ranges = CURLY_QUOTES.test(program) ? null : spaces(program);
  if (!ranges) return null;
  let text = "";
  let from = 0;
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    text += `${program.slice(from, start)} `;
    from = end;
  }
  return text + program.slice(from);
}

/**
 * The command without the member names of its PowerShell program. `wholeProgram` says the command is a PowerShell
 * program itself (a line the platform encoded); otherwise only the program of `powershell -Command "…"` is one.
 */
export function withoutPowerShellMembers(command: string, wholeProgram = false): string {
  if (wholeProgram) return withoutMemberNames(command) ?? command;
  const program = quotedPowerShellProgram(command);
  // cmd.exe still expands `%name%` inside the quotes, and `!name!` where delayed expansion is on, which can put
  // quotes in; a backslash before the closing quote would make it one of the program's.
  if (program === null || /%[^%]*%|![^!]*!|\\$/.test(program)) return command;
  const bare = withoutMemberNames(program);
  if (bare === null) return command;
  const whole = command.trim();
  return `${whole.slice(0, whole.length - program.length - 1)}${bare}"`;
}
