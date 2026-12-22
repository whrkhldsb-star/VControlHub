/** A command without its quoting: the whole text, its pipelines, and its simple commands (split on `;`, `&`, `|` and newlines). */
export type CommandText = { text: string; pipelines: string[]; statements: string[]; windows: boolean };

export type CommandTest = (command: CommandText) => boolean;
/** `reason` is stored with a request; its label is `commandsPage.riskReason.<cause>`, without the level in front. */
export type PatternRule = { reason: string; test: CommandTest };

/**
 * The text a shell acts on once quotes and escapes are gone, so a word reads the same however it was written
 * (`r''m '-rf' /srv`) and whoever runs it (`bash -c "rm -rf /srv"`). On Windows a backslash separates folders;
 * cmd.exe escapes with `^` and PowerShell with a backtick.
 */
export function commandText(command: string, operatingSystem: string): CommandText {
  const windows = operatingSystem.toUpperCase() === "WINDOWS";
  const text = windows
    ? command.replace(/[\^`]\r?\n/g, " ").replace(/["'^`]/g, "")
    : command.replace(/\\\r?\n/g, " ").replace(/["'\\]/g, "");
  const parts = (separator: RegExp) => text.split(separator).filter((part) => part.trim() !== "");
  return { text, pipelines: parts(/\|\||&&|;|\n/), statements: parts(/[;&|\n]/), windows };
}

/**
 * A program where a command can start: first, after a wrapper (`sudo`, `bash -c`, `xargs`) or inside a substitution, by
 * its bare name or from a system directory. What a wrapper runs is an ordinary argument, so an argument that merely
 * reads like the program counts too.
 */
export function program(names: string): RegExp {
  return new RegExp(String.raw`(?:^|[\s(!{=|\`\\])(?:/(?:usr/)?(?:local/)?s?bin/)?(?:${names})(?:\.exe)?(?=[\s;(){}\`]|$)`, "i");
}

/** One whole argument. */
export function word(pattern: string, flags = ""): RegExp {
  return new RegExp(String.raw`(?:^|\s)(?:${pattern})(?=\s|$)`, flags);
}

/** Every pattern, each after the end of the one before it. No pattern gets a second start, so the search stays linear. */
export function inOrder(...patterns: RegExp[]): (text: string) => boolean {
  return (text) => {
    let rest = text;
    for (const pattern of patterns) {
      const match = pattern.exec(rest);
      if (!match) return false;
      rest = rest.slice(match.index + match[0].length);
    }
    return true;
  };
}

export function anyStatement(test: (statement: string) => boolean): CommandTest {
  return ({ statements }) => statements.some(test);
}

/** The patterns in this order within one simple command. */
export function inStatement(...patterns: RegExp[]): CommandTest {
  return anyStatement(inOrder(...patterns));
}

export function anyOf(...tests: CommandTest[]): CommandTest {
  return (command) => tests.some((test) => test(command));
}

/** The words after a program, or null when the statement does not run it. */
export function operandsOf(name: RegExp): (statement: string) => string[] | null {
  return (statement) => {
    const match = name.exec(statement);
    return match && statement.slice(match.index + match[0].length).trim().split(/\s+/);
  };
}
