export type ShellChain = {
  /** Statements split on unquoted `&&`, `||`, `;` and newlines; each is its pipeline's segments (split on `|`). */
  statements: string[][];
  /** Command or process substitution, backticks, or a background `&`: never judged statement by statement. */
  unsafe: boolean;
  /** An operator with nothing on one side (`a &&`, `| b`, `;;`). */
  malformed: boolean;
};

/**
 * Split a POSIX command line into its statements and pipeline segments, respecting quotes: an operator inside
 * `'...'` or `"..."` (`grep -E "error|warn"`, `echo "a; b"`) is text, not syntax. Linear in the input.
 *
 * Substitution is reported as unsafe wherever the shell would still perform it: `$(` and backticks outside
 * single quotes (double quotes do not stop them), `<(` / `>(` outside quotes. A lone `&` that is not part of a
 * redirection (`>&`, `<&`, `&>`) runs the statement in the background and is unsafe too.
 *
 * A comment is unsafe as well. The shell drops everything from an unquoted `#` that starts a word to the end of
 * the line, quotes included, while this parser would open a string at a quote inside the comment and read the
 * lines after it as text (`echo ok # don't` + newline + `kubectl delete ns prod # it's` is two commands, not one
 * `echo`). Nothing after such a `#` can be trusted to be what the shell runs, so the command is never judged
 * statement by statement.
 */
export function parseShellChain(command: string): ShellChain {
  const statements: string[][] = [];
  const operators: string[] = [];
  let pipeline: string[] = [];
  let current = "";
  let unsafe = false;
  let malformed = false;
  let inSingle = false;
  let inDouble = false;
  const endSegment = () => { pipeline.push(current); current = ""; };
  const endStatement = (operator: string) => {
    endSegment();
    statements.push(pipeline);
    operators.push(operator);
    pipeline = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      current += ch;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      // An escaped character is text (outside single quotes), whatever it is.
      current += ch + next;
      i += 1;
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(")) unsafe = true;
    if (inDouble) {
      if (ch === '"') inDouble = false;
      current += ch;
      continue;
    }
    if (ch === "'") { inSingle = true; current += ch; continue; }
    if (ch === '"') { inDouble = true; current += ch; continue; }
    if ((ch === "<" || ch === ">") && next === "(") unsafe = true;
    // A word starts at the beginning of a segment, after a blank or after an operator character.
    if (ch === "#" && (current === "" || /[\s()<>&]$/.test(current))) unsafe = true;
    if (ch === "\n" || ch === ";") { endStatement(ch); continue; }
    if (ch === "&" && next === "&") { endStatement("&&"); i += 1; continue; }
    if (ch === "|" && next === "|") { endStatement("||"); i += 1; continue; }
    if (ch === "|") { endSegment(); continue; }
    if (ch === "&") {
      const previous = command[i - 1];
      // Part of a redirection (`>&2`, `<&3`, `&>file`): left for the write-redirection check.
      if (previous !== ">" && previous !== "<" && next !== ">") unsafe = true;
    }
    current += ch;
  }
  endSegment();
  statements.push(pipeline);
  const kept: string[][] = [];
  statements.forEach((segments, index) => {
    const empty = segments.length === 1 && segments[0]!.trim() === "";
    if (empty) {
      // Blank lines and a trailing `;` are not statements; anything else with an empty side is malformed.
      const before = index === 0 ? undefined : operators[index - 1];
      const after = operators[index];
      const blank = (before === undefined || before === "\n" || before === ";") && (after === undefined || after === "\n");
      if (!blank) malformed = true;
      return;
    }
    if (segments.some((segment) => segment.trim() === "")) malformed = true;
    kept.push(segments);
  });
  return { statements: kept, unsafe, malformed };
}

type PosixToken = {
  value: string;
  quoted: boolean;
  escaped: boolean;
  hasUnquotedGlob: boolean;
  hasUnquotedBrace: boolean;
};

/**
 * Real POSIX shell word tokenizer for a single pipeline segment.
 * Unquotes `'...'`, `"..."`, and backslash escapes so obfuscated flags or binaries
 * (`find /srv -de''lete`, `rg --p''re=rm`, `sort '-o'`, `find /srv -dele\te`)
 * are evaluated as bash actually executes them. Returns `null` on unclosed quotes,
 * ANSI-C `$'...'`, `$` variable/command expansion, or backticks (caller fails closed to `high`).
 */
export function tokenizePosixSegment(segment: string): PosixToken[] | null {
  const tokens: PosixToken[] = [];
  let value = "";
  let inToken = false;
  let quoted = false;
  let escaped = false;
  let hasUnquotedGlob = false;
  let hasUnquotedBrace = false;
  let inSingle = false;
  let inDouble = false;
  let i = 0;

  while (i < segment.length) {
    const ch = segment[i]!;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        value += ch;
      }
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        i += 1;
        continue;
      }
      if (ch === "$" || ch === "`") return null;
      if (ch === "\\" && i + 1 < segment.length) {
        const next = segment[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
          value += next;
          escaped = true;
          i += 2;
          continue;
        }
      }
      value += ch;
      i += 1;
      continue;
    }
    if (ch === "'" ) {
      inSingle = true;
      inToken = true;
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      inToken = true;
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === "$" || ch === "`") return null;
    if (ch === "\\") {
      if (i + 1 >= segment.length) return null;
      value += segment[i + 1]!;
      inToken = true;
      escaped = true;
      i += 2;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push({ value, quoted, escaped, hasUnquotedGlob, hasUnquotedBrace });
        value = "";
        inToken = false;
        quoted = false;
        escaped = false;
        hasUnquotedGlob = false;
        hasUnquotedBrace = false;
      }
      i += 1;
      continue;
    }
    if (ch === "*" || ch === "?" || ch === "[") hasUnquotedGlob = true;
    if (ch === "{") hasUnquotedBrace = true;
    value += ch;
    inToken = true;
    i += 1;
  }

  if (inSingle || inDouble) return null;
  if (inToken) tokens.push({ value, quoted, escaped, hasUnquotedGlob, hasUnquotedBrace });
  return tokens;
}

/**
 * Unquote POSIX shell words from a command string so quoted/escaped paths like
 * `/etc/'sh'adow` or `/etc/sh\adow` are inspected as bash actually sees them.
 */
export function extractUnquotedShellWords(command: string) {
  const words: Array<{ value: string; shellPattern: string; hasUnquotedGlobOrBrace: boolean; programPattern: boolean }> = [];
  let current = "";
  let shellPattern = "";
  let hasUnquotedGlobOrBrace = false;
  let inToken = false;
  let inSingle = false;
  let inDouble = false;
  let nextIsPattern = false;
  const finishWord = () => {
    if (!inToken) return;
    // These options interpret the next argument as a filename pattern even when the shell does not.
    words.push({ value: current, shellPattern, hasUnquotedGlobOrBrace, programPattern: nextIsPattern || /^(?:--(?:include|glob|iglob)=|-g.)/.test(current) });
    nextIsPattern = /^(?:-i?(?:name|path|wholename|lname)|--(?:include|glob|iglob)|-g)$/.test(current);
    current = shellPattern = "";
    hasUnquotedGlobOrBrace = inToken = false;
  };
  const literal = (ch: string) => {
    current += ch;
    // No canonical probe contains a literal wildcard. Preserve its position without letting
    // a quoted ** or brace activate the recursive/brace shortcut in a partly unquoted word.
    shellPattern += /[*?[\]{}]/.test(ch) ? "\0" : ch;
  };
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        literal(ch);
      }
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\" && i + 1 < command.length && /["\\$`\n]/.test(command[i + 1]!)) {
        if (command[i + 1] !== "\n") literal(command[i + 1]!);
        i += 2;
        continue;
      } else {
        literal(ch);
      }
      i += 1;
      continue;
    }
    if (ch === "'" ) {
      inSingle = true;
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      if (command[i + 1] !== "\n") { literal(command[i + 1]!); inToken = true; }
      i += 2;
      continue;
    }
    if (/[\s;&|<>()]/.test(ch)) {
      finishWord();
      if (/[;&|<>()\n]/.test(ch)) nextIsPattern = false;
      i += 1;
      continue;
    }
    if (ch === "*" || ch === "?" || ch === "[" || ch === "{") hasUnquotedGlobOrBrace = true;
    current += ch;
    shellPattern += ch;
    inToken = true;
    i += 1;
  }
  finishWord();
  return words;
}
