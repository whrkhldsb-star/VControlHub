/** Commands that delete folders or everything in one, or take apart what a system starts and lives from. */
import { anyStatement, inOrder, operandsOf, program, word, type CommandTest } from "./command-text";

const SYSTEM_DIRECTORIES =
  /^(?:\/|~|\$\{?HOME\}?|\/(?:etc|usr|var|bin|sbin|lib|lib64|boot|root|home|opt|srv|sys|proc|dev)|[a-z]:|(?:[a-z]:|%SystemDrive%|\$env:SystemDrive)\/(?:windows|users|program|programdata)|%(?:SystemRoot|SystemDrive|windir)%|\$env:(?:SystemRoot|SystemDrive|windir))$/i;

/** A directory the system or every user's files live in, itself or everything in it: `/`, `/etc/*`, `~`, `C:\Windows`. */
function isSystemDirectory(operand: string): boolean {
  return SYSTEM_DIRECTORIES.test(operand.replace(/[\\/]+/g, "/").replace(/(?<=\/)\*$/, "").replace(/(?<=.)\/$/, ""));
}

// `git rm` keeps what it removes in the history, and `terraform state rm` only forgets it.
export const deletionOperands = operandsOf(/(?:^|[\s(!{=`\\/])(?:rm(?<!\b(?:git|state)\s{1,8}rm)|rd|rmdir|del|erase|ri|Remove-Item)(?:\.exe)?(?=\s)/i);
/** `-rf`, `--recursive`, PowerShell's `-Recurse` and its short forms, cmd.exe's `/s`. */
const INTO_FOLDERS = /^(?:-[dfiv]*r[dfirv]*|-re[a-z]*(?::\$?true)?|--r[a-z]*|(?:\/[a-z])*\/s(?:\/[a-z])*)$/i;
const FORCED = /^(?:-[dfiv]*f[dfirv]*|--force)$/i;

export const deletesSystemDirectory = anyStatement((statement) => {
  const operands = deletionOperands(statement);
  return operands !== null && operands.some((operand) => INTO_FOLDERS.test(operand) || FORCED.test(operand)) && operands.some(isSystemDirectory);
});

const TEMPORARY = new RegExp(
  String.raw`^(?:/(?:var/)?tmp|/var/lib/apt/lists|(?:[a-z]:/windows|(?:%|\$env:)(?:windir|systemroot)%?)/(?:temp|softwaredistribution(?:/download)?)|[a-z]:/temp|[a-z]:/users/[^/]+/appdata/local/temp|%te?mp%|\$env:te?mp)/.`,
  "i",
);
/**
 * Whatever made it makes it again: anything below a temporary, log or cache folder, a cache itself, and build output
 * itself or everything in it. All of `/var/log` at once takes the folders services write to.
 */
export function isDisposable(operand: string): boolean {
  const path = operand.replace(/[\\/]+/g, "/").replace(/(?<=.)\/$/, "");
  if (/(?:^|\/)\.\.(?:\/|$)/.test(path) || path === "/var/log/*") return false;
  return TEMPORARY.test(path) ||
    /^\$\{?\w*te?mp\w*\}?(?:\/|$)/i.test(path) ||
    /(?:^|\/)logs?\/./i.test(path) ||
    /(?:^|\/)(?:(?:node_modules|__pycache__|[\w.-]*caches?)(?:\/.*)?|(?:dist|build|coverage|\.(?:next|turbo|venv))(?:\/\*)?)$/i.test(path);
}

/** Everything in a folder: `/srv/uploads/*`, `D:\backup\*.*`. */
function emptiesFolder(operand: string): boolean {
  return /(?:^|[\\/])\*(?:\.\*)?$/.test(operand) && !isDisposable(operand);
}

/** Whether a deletion goes into folders, or takes all the files of one, and none of that is made again. `listed`: its targets come from `deletesListing`. */
function deletesFolders(statement: string, listed: boolean): boolean {
  const words = deletionOperands(statement);
  if (!words) return false;
  const targets = words
    .filter((entry, index) => !/^(?:-.*|(?:\/[a-z])+|\d?>.*|[{}()]+)$/i.test(entry) && !/^-(?:ErrorAction|ea|Filter|Include|Exclude)$/i.test(words[index - 1] ?? ""))
    .map((entry) => entry.replace(/[,})]+$/, ""));
  if (!words.some((entry) => INTO_FOLDERS.test(entry))) return targets.some(emptiesFolder);
  return targets.length === 0 ? !listed : !targets.every(isDisposable);
}

/** Tests that pick some of what `find` walks. Without one, its action takes everything below the directory. */
const FIND_NARROWS = word("-(?:i?name|i?path|i?wholename|i?regex|i?lname|[acm](?:time|min)|newer\\w*|size|empty|user|group|perm|links|inum|nouser|nogroup)", "i");

const findDeletes = inOrder(program("find"), /\s-(?:delete|exec(?:dir)?\s+(?:\/\S*\/)?(?:rm|shred|unlink))(?=\s|$)/i);
const isFind = program("find");
const deletesGiven = /\bxargs\s[^\n]{0,200}?\b(?:rm|shred|unlink)\b/;
const findOperands = operandsOf(program("find"));
const deletesRegistryKey = inOrder(program("reg"), word("delete", "i"));
const REGISTRY_VALUE = word("/v[ea]?", "i");

const listingOperands = operandsOf(program("Get-ChildItem|gci|dir|ls"));
const LISTING_NARROWS = /\s-(?:Filter|Include|Exclude)\b|\|\s*(?:Where(?:-Object)?\b|\?)|\*\.\w/i;
/** `Get-ChildItem D:\data | Remove-Item`: PowerShell's `find … -delete`. Narrowed to some entries, it still takes whole folders with `-Recurse`. */
export const deletesListing: CommandTest = ({ pipelines }) => pipelines.some((pipeline) => {
  const [listing, ...stages] = pipeline.split("|");
  const operands = listingOperands(listing!);
  const deletion = stages.map((stage) => /\$_\.Delete\(/i.test(stage) ? [stage] : deletionOperands(`${stage} `)).find((words) => words !== null);
  if (!operands || !deletion || !emptiesFolder(`${operands.find((operand) => operand !== "" && !operand.startsWith("-")) ?? "."}/*`)) return false;
  return !LISTING_NARROWS.test(pipeline) || (deletion.some((entry) => INTO_FOLDERS.test(entry)) && !/\s-File\b/i.test(listing!));
});

/** Ansible's words for the same on every host of a group. */
const ansible = program("ansible");
/** With `-x` it also takes what git ignores: `.env`, uploads, a local database. */
const cleansIgnoredFiles = inOrder(program("git"), /\sclean\b/, word("-[a-zA-Z]*[xX][a-zA-Z]*"));

export const deletesDirectoryTree: CommandTest = ({ pipelines }) => pipelines.some((pipeline) => {
  const stages = pipeline.split(/[|&]/);
  const listed = listingOperands(stages[0]!) !== null && !/\bxargs\b/.test(pipeline);
  const handsOver = deletesGiven.test(pipeline);
  return stages.some((statement) =>
    deletesFolders(statement, listed) ||
    cleansIgnoredFiles(statement) ||
    ((findDeletes(statement) || (handsOver && isFind.test(statement))) && !FIND_NARROWS.test(statement) && !isDisposable(`${findOperands(statement)![0]}/*`)) ||
    (ansible.test(statement) && /\bpath=/.test(statement) && /\bstate=absent\b/.test(statement)) ||
    /\b(?:rimraf|rmtree|rm_rf?)\b|\brm(?:Sync)?\([^)]{0,300}\brecursive\b|\bDirectory\]::Delete\(/i.test(statement) ||
    (deletesRegistryKey(statement) && !REGISTRY_VALUE.test(statement)));
});

/** Files a host starts from, or lets people in by. */
const VITAL_FILES = /^\/(?:boot\/.|etc\/(?:(?:passwd|group|shadow|gshadow|fstab|sudoers|nsswitch\.conf|network\/interfaces)$|(?:pam\.d|netplan)\/.|ssh\/(?:sshd_config|\*)$))/;
/** Written over from the start: `> /etc/fstab` and `tee /etc/fstab`, not `>> /etc/fstab` and `tee -a`. */
const OVERWRITES_VITAL_FILE = /(?:(?:^|[^>&\d])>|\btee(?:\s+(?!-a\b|--append\b)-\S+)*)\s*\/etc\/(?:passwd|group|fstab)(?=\s|$)/;

/** Moving a system directory away, changing the owner or mode of everything below it, or deleting a vital file leaves a host that no longer starts. */
const moveOperands = operandsOf(program("mv"));
const ownershipOperands = operandsOf(program("chmod|chown|chgrp|icacls|takeown"));
export const changesSystemDirectory = anyStatement((statement) => {
  if (moveOperands(statement)?.slice(0, -1).some(isSystemDirectory)) return true;
  if (deletionOperands(statement)?.some((operand) => VITAL_FILES.test(operand)) || OVERWRITES_VITAL_FILE.test(statement)) return true;
  const operands = ownershipOperands(statement);
  return operands !== null && operands.some((operand) => /^(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive|\/[trTR])$/.test(operand)) && operands.some(isSystemDirectory);
});
