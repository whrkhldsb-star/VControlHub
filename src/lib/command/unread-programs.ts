/** Commands that run a program nobody can have read: fetched, decoded or put together as they run. */
import { anyOf, inOrder, inStatement, program, word, type CommandTest, type CommandText } from "./command-text";

const FETCHES = /\b(?:curl|wget|fetch|irm|iwr|Invoke-RestMethod|Invoke-WebRequest|DownloadString|DownloadData)\b/i;
/** Runs the program text it is fed: any shell, and an interpreter given neither a script nor `-c`. */
const RUNS_INPUT =
  /^\s*(?:sudo\s+(?:-\S+\s+)*(?:[\w.-]+\s+)?)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:(?:ba|da|z|k|a)?sh\b|(?:python[\d.]*|node|perl|ruby|php)\s*(?:$|-(?:\s|$)))/i;
/** `sh -c "$(…)"`, `bash <(…)`, `. <(…)`: the output of what stands inside becomes the program. */
const RUNS_SUBSTITUTION = /(?:^|[\s(!{=`/])(?:(?:ba|da|z|k|a)?sh|python[\d.]*|node|perl|ruby|php|source|\.)\s+(?:-\S+\s+)*(?:\$\(|`|<\()/;

const DECODERS = [
  inOrder(/\bbase(?:32|64)\b/i, word("-[a-z]*d[a-z]*|--decode", "i")),
  inOrder(/\bxxd\b/, word("-[a-z]*r[a-z]*")),
  inOrder(/\bopenssl\b/, word("-d")),
];

function decodes(stage: string): boolean {
  const text = stage.replace(/[()`]/g, " ");
  return DECODERS.some((decoder) => decoder(text));
}

/** A shell or interpreter runs what `source` puts out, through a pipe or a substitution. */
function runsOutputOf(source: (text: string) => boolean): CommandTest {
  return ({ pipelines }) => pipelines.some((pipeline) => {
    const stages = pipeline.split("|");
    const from = stages.findIndex(source);
    if (from >= 0 && stages.slice(from + 1).some((stage) => RUNS_INPUT.test(stage))) return true;
    const substitution = RUNS_SUBSTITUTION.exec(pipeline);
    return substitution !== null && source(pipeline.slice(substitution.index));
  });
}

const INVOKES = program("iex|Invoke-Expression");
/** PowerShell's ways to run a string as a program. `iex` is a program of its own on Linux. */
function runsPowerShellText({ text, statements, windows }: CommandText): boolean {
  return (windows || /\b(?:powershell|pwsh)\b/i.test(text)) &&
    (/\bscriptblock\]::Create\b/i.test(text) || statements.some((statement) => INVOKES.test(statement)));
}

/** `eval "$(ssh-agent -s)"` and its like only set the variables a known tool prints. */
const SETS_NO_ENVIRONMENT = /^\s+(?!\$\((?:ssh-agent|keychain|brew|rbenv|pyenv|nodenv|fnm|direnv|minikube|docker-machine|dircolors)\s)/;

const FETCHES_FILE = /\b(?:curl|wget|iwr|Invoke-WebRequest|Start-BitsTransfer|DownloadFile|certutil)\b|\bcopy\(\s*https?:/i;
/** What a statement starts: the file an interpreter is given, or the first word. */
const STARTS =
  /^\s*(?:sudo\s+(?:-\S+\s+)*)?((?:(?:ba|da|z|k|a)?sh|python[\d.]*|node|perl|ruby|php|source|\.|pwsh|powershell|call|cmd)(?:\.exe)?\s+(?:[-/][a-z]\S*\s+)*)?([^\s"']+)/i;
const SCRIPT_NAME = /\.(?:sh|bash|py|pl|rb|js|ps1|bat|cmd|vbs)$/i;
const baseName = (path: string) => path.replace(/[?#].*$/, "").replace(/^.*[\\/]/, "");

/** A script that `source` puts into a file and the same command starts: nobody has read it in between. */
function startsFileOf(source: (statement: string) => boolean): CommandTest {
  return ({ statements }) => {
    const written = new Set<string>();
    return statements.some((statement) => {
      if (source(statement)) {
        for (const part of statement.split(/[\s(),>]+/)) written.add(baseName(part));
        return false;
      }
      const [, interpreter, file] = STARTS.exec(statement) ?? [];
      return file !== undefined && (interpreter !== undefined || SCRIPT_NAME.test(file)) && baseName(file) !== "" && written.has(baseName(file));
    });
  };
}

/** A pipe into a shell, a substitution, PowerShell's `iex` or a file in between: another host's answer is run. */
export const runsFetchedProgram: CommandTest = anyOf(
  runsOutputOf((text) => FETCHES.test(text)),
  (command) => FETCHES.test(command.text) && runsPowerShellText(command),
  startsFileOf((statement) => FETCHES_FILE.test(statement)),
);

export const runsDecodedProgram: CommandTest = anyOf(
  runsOutputOf(decodes),
  startsFileOf((statement) => decodes(statement) && statement.includes(">")),
  ({ text }) => /\b(?:exec|eval)\([^\n]{0,200}?\bb64decode\b/.test(text),
);

export const evaluatesText: CommandTest = anyOf(inStatement(program("eval"), SETS_NO_ENVIRONMENT), runsPowerShellText);

export const runsEncodedPowerShell: CommandTest = anyOf(
  inStatement(program("powershell|pwsh"), word("-(?:e|ec|en|enc|enco[a-z]*)", "i")),
  (command) => /\bFromBase64String\b/i.test(command.text) && runsPowerShellText(command),
);
