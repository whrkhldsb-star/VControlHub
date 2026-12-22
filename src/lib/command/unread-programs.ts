/** Commands that run a program nobody can have read: fetched, decoded or put together as they run. */
import { anyOf, inOrder, inStatement, program, word, type CommandTest, type CommandText } from "./command-text";

const FETCHES = /\b(?:curl|wget|fetch|irm|iwr|Invoke-RestMethod|Invoke-WebRequest|DownloadString|DownloadData)\b/i;
/** Runs the program text it is fed: any shell, and an interpreter given neither a script nor `-c`. */
const RUNS_INPUT =
  /^\s*(?:sudo\s+(?:-\S+\s+)*(?:[\w.-]+\s+)?)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:(?:ba|da|z|k|a)?sh\b|(?:python[\d.]*|node|perl|ruby|php)\s*-?\s*$)/i;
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

/** A pipe into a shell, a substitution or PowerShell's `iex` runs what another host answers. */
export const runsFetchedProgram: CommandTest =
  anyOf(runsOutputOf((text) => FETCHES.test(text)), (command) => FETCHES.test(command.text) && runsPowerShellText(command));

export const runsDecodedProgram: CommandTest = runsOutputOf(decodes);

export const evaluatesText: CommandTest = anyOf(inStatement(program("eval"), SETS_NO_ENVIRONMENT), runsPowerShellText);

export const runsEncodedPowerShell: CommandTest = anyOf(
  inStatement(program("powershell|pwsh"), word("-(?:e|ec|en|enc|enco[a-z]*)", "i")),
  (command) => /\bFromBase64String\b/i.test(command.text) && runsPowerShellText(command),
);
