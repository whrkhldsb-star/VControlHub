/** Commands that delete folders, or take apart the folders a system lives in. */
import { anyStatement, inOrder, operandsOf, program, word, type CommandTest } from "./command-text";

const SYSTEM_DIRECTORIES =
  /^(?:\/|~|\$\{?HOME\}?|\/(?:etc|usr|var|bin|sbin|lib|lib64|boot|root|home|opt|srv|sys|proc|dev)|[a-z]:|(?:[a-z]:|%SystemDrive%|\$env:SystemDrive)\/(?:windows|users|program|programdata)|%(?:SystemRoot|SystemDrive|windir)%|\$env:(?:SystemRoot|SystemDrive|windir))$/i;

/** A directory the system or every user's files live in, itself or everything in it: `/`, `/etc/*`, `~`, `C:\Windows`. */
function isSystemDirectory(operand: string): boolean {
  return SYSTEM_DIRECTORIES.test(operand.replace(/[\\/]+/g, "/").replace(/(?<=\/)\*$/, "").replace(/(?<=.)\/$/, ""));
}

// `git rm` keeps what it removes in the history.
const deletionOperands = operandsOf(/(?:^|[\s(!{=`\\/])(?:rm(?<!\bgit\s{1,8}rm)|rd|rmdir|del|erase|ri|Remove-Item)(?:\.exe)?(?=\s)/i);
/** `-rf`, `--recursive`, PowerShell's `-Recurse` and its short forms, cmd.exe's `/s`. */
const INTO_FOLDERS = /^(?:-[dfiv]*r[dfirv]*|-re[a-z]*(?::\$?true)?|--r[a-z]*|(?:\/[a-z])*\/s(?:\/[a-z])*)$/i;
const FORCED = /^(?:-[dfiv]*f[dfirv]*|--force)$/i;

export const deletesSystemDirectory = anyStatement((statement) => {
  const operands = deletionOperands(statement);
  return operands !== null && operands.some((operand) => INTO_FOLDERS.test(operand) || FORCED.test(operand)) && operands.some(isSystemDirectory);
});

/** Below a temporary or cache directory, or build output itself or everything in it: whatever made it makes it again. */
function isDisposable(operand: string): boolean {
  const path = operand.replace(/[\\/]+/g, "/").replace(/(?<=.)\/$/, "");
  if (/(?:^|\/)\.\.(?:\/|$)/.test(path)) return false;
  return /^(?:\/(?:var\/)?tmp|\/var\/(?:cache|lib\/apt\/lists)|[a-z]:(?:\/windows)?\/temp|[a-z]:\/users\/[^/]+\/appdata\/local\/temp|%te?mp%|\$env:te?mp)\/./i.test(path) ||
    /^\$\{?\w*te?mp\w*\}?(?:\/|$)/i.test(path) ||
    /(?:^|\/)(?:(?:node_modules|__pycache__|\.cache)(?:\/.*)?|(?:dist|build|coverage|\.(?:next|turbo|pytest_cache|venv))(?:\/\*)?)$/.test(path);
}

/** Whether a deletion goes into folders and takes anything that is not made again. */
function deletesFolders(statement: string): boolean {
  const words = deletionOperands(statement);
  if (!words?.some((entry) => INTO_FOLDERS.test(entry))) return false;
  const targets = words.filter((entry, index) => !/^(?:-.*|(?:\/[a-z])+|\d?>.*)$/i.test(entry) && !/^-(?:ErrorAction|ea|Filter|Include|Exclude)$/i.test(words[index - 1] ?? ""));
  return targets.length === 0 || !targets.every(isDisposable);
}

/** Tests that pick some of what `find` walks. Without one, its action takes everything below the directory. */
const FIND_NARROWS = word("-(?:i?name|i?path|i?wholename|i?regex|i?lname|[acm](?:time|min)|newer\\w*|size|empty|user|group|perm|links|inum|nouser|nogroup)", "i");

const findDeletes = inOrder(program("find"), /\s-(?:delete|exec(?:dir)?\s+(?:\/\S*\/)?rm)(?=\s|$)/i);
const findOperands = operandsOf(program("find"));
const deletesRegistryKey = inOrder(program("reg"), word("delete", "i"));
const REGISTRY_VALUE = word("/v[ea]?", "i");

const listsFolders = inOrder(program("Get-ChildItem|gci|dir|ls"), word("-r(?:e\\w*)?", "i"));
const LISTING_NARROWS = /\s-(?:Filter|Include|Exclude)\b|\|\s*(?:Where(?:-Object)?\b|\?)/i;
/** `Get-ChildItem … -Recurse | Remove-Item`: PowerShell's `find … -delete`. */
export const deletesListing: CommandTest = ({ pipelines }) => pipelines.some((pipeline) => {
  const [listing, ...stages] = pipeline.split("|");
  return listsFolders(listing!) && !LISTING_NARROWS.test(pipeline) && stages.some((stage) => deletionOperands(`${stage} `) !== null);
});

export const deletesDirectoryTree = anyStatement((statement) =>
  deletesFolders(statement) ||
  (findDeletes(statement) && !FIND_NARROWS.test(statement) && !isDisposable(findOperands(statement)![0] ?? "")) ||
  /\b(?:rimraf|rmtree|rm_rf?)\b|\brm(?:Sync)?\([^)]{0,300}\brecursive\b|\bDirectory\]::Delete\(/i.test(statement) ||
  (deletesRegistryKey(statement) && !REGISTRY_VALUE.test(statement)));

/** Moving a system directory away, or changing the owner or mode of everything below it, leaves a host that no longer starts. */
const moveOperands = operandsOf(program("mv"));
const ownershipOperands = operandsOf(program("chmod|chown|chgrp|icacls|takeown"));
export const changesSystemDirectory = anyStatement((statement) => {
  if (moveOperands(statement)?.slice(0, -1).some(isSystemDirectory)) return true;
  const operands = ownershipOperands(statement);
  return operands !== null && operands.some((operand) => /^(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive|\/[trTR])$/.test(operand)) && operands.some(isSystemDirectory);
});
