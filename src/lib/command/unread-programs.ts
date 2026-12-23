/** Commands that run a program nobody can have read: fetched, decoded or put together as they run. */
import { anyOf, inOrder, inStatement, program, word, type CommandTest, type CommandText } from "./command-text";

const FETCHES = /\b(?:curl|wget|fetch|irm|iwr|Invoke-RestMethod|Invoke-WebRequest|DownloadString|DownloadData)\b/i;
const SHELL = /^(?:ba|da|z|k|a|c|tc|fi)?sh$/i;
const INTERPRETER = /^(?:python[\d.]*|node|perl|ruby|php|pwsh|powershell|cmd)$/i;
/** They run the program they are given, on this host, another one or in a container, and hand it their input. */
const HANDS_INPUT_ON = /^(?:sudo|doas|su|env|nohup|setsid|timeout|time|nice|ionice|stdbuf|exec|command|busybox|chroot|ssh|docker|podman|kubectl)$/i;

/** `sh -c '…'` was given its program and what it is fed is data, unless that program asks for it (`$(cat)`). */
const HAS_ITS_PROGRAM = /^(?:-(?![-s])\S+ )*-[a-z]*c /i;

/** `sudo su -` and `sudo -i` are a shell of their own, and `xargs bash -c` runs each line it is given. */
const IS_SHELL =
  /(?:^|\s)(?:su(?:\s+-\S*)*(?:\s+[\w.-]+)?|sudo\s+-[is])\s*$|^\s*(?:sudo\s+)?xargs\s[^|]*?\b(?:ba|da|z|k)?sh\s+-[a-z]*c(?:\s+[{%]\S*)?\s*$/i;

/** Runs the program text it is fed: any shell, and an interpreter given neither a script nor `-c`. */
function runsInput(stage: string): boolean {
  if (IS_SHELL.test(stage)) return true;
  const words = stage.replace(/\d?>{1,2}(?:&\d|\s*\S+)/g, " ").split(/[\s(){}`]+/).filter(Boolean);
  let wrapped = false;
  let mayBeValue = false;
  for (const [index, given] of words.entries()) {
    const name = given.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "");
    const rest = words.slice(index + 1);
    if (SHELL.test(name)) return !HAS_ITS_PROGRAM.test(`${rest.join(" ")} `) || /\$\(|`/.test(stage);
    if (INTERPRETER.test(name)) return rest.length === 0 || rest[0] === "-" || rest.at(-1) === "-";
    if (HANDS_INPUT_ON.test(name) || (index === 0 || wrapped) && /^\w+=/.test(given)) wrapped = mayBeValue = true;
    // `-u deploy`, `timeout 60`, `ssh web1`, `docker exec -i app`: one word may belong to what stands before it.
    else if (wrapped && given.startsWith("-")) mayBeValue = true;
    else if (mayBeValue) mayBeValue = false;
    else return false;
  }
  return false;
}

/** `curl … | (cd /tmp && bash)`: the group hands its input to the shell inside. */
const GROUP_WITH_SHELL = /\|\s*(?:sudo\s+)?[({][^)}]{0,200}?[\s;&(](?:ba|da|z|k)?sh\s*[;)}]/i;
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
    if (from >= 0 && stages.slice(from + 1).some(runsInput)) return true;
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
  ({ text }) => FETCHES.test(text) && GROUP_WITH_SHELL.test(text),
  (command) => FETCHES.test(command.text) && runsPowerShellText(command),
  startsFileOf((statement) => FETCHES_FILE.test(statement)),
  ({ text }) => /\b(?:exec|eval)\([^\n]{0,200}?\b(?:urlopen|requests\.get|file_get_contents)\(/.test(text),
);

export const runsDecodedProgram: CommandTest = anyOf(
  runsOutputOf(decodes),
  startsFileOf((statement) => decodes(statement) && statement.includes(">")),
  ({ text }) => /\b(?:exec|eval)\([^\n]{0,200}?\bb64decode\b/.test(text),
);

export const evaluatesText: CommandTest = anyOf(inStatement(program("eval"), SETS_NO_ENVIRONMENT), runsPowerShellText);

/** PowerShell takes every beginning of `-EncodedCommand`, and `-ec`. `-Encoding UTF8` is an argument of what it runs. */
const ENCODED_COMMAND = String.raw`[-/](?:e|ec|en|enc|enco|encod|encode[a-z]*)`;

export const runsEncodedPowerShell: CommandTest = anyOf(
  inStatement(program("powershell|pwsh"), word(ENCODED_COMMAND, "i")),
  (command) => /\bFromBase64String\b/i.test(command.text) && runsPowerShellText(command),
);
