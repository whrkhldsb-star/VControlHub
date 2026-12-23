/**
 * Whether a command can bring a secret to light: it reads, copies or rewrites a file that holds passwords or keys, or
 * asks a secret store for one. Naming such a file is not enough. Everyday commands point a program at its key
 * (`ssh -i`, `--env-file`), change who may open it (`chmod 600 server.key`) or write its path into a configuration.
 *
 * The output of a command that reads a secret is kept from the AI model, so a name that goes on to another program
 * (`ls ~/.ssh/id_rsa | xargs cat`) counts as read.
 */
import { anyOf, commandText, inStatement, program, word } from "./command-text";
import { withoutHereDocuments } from "./posix-shell";
import { withoutPowerShellMembers } from "./powershell-members";
import { commandMentionsSensitivePath, isSensitiveRemotePath } from "./sensitive-paths";

/** Commands that print a stored secret and name no file. */
const asksSecretStore = anyOf(
  // The addresses where a cloud host hands out its own credentials.
  ({ text }) => /(?:169\.254\.169\.254|metadata\.google\.internal|100\.100\.100\.200)\S*(?:credential|token|identity|user-?data)/i.test(text),
  inStatement(program("getent"), word("g?shadow")),
  inStatement(program("gpg2?"), word("--export-secret-(?:sub)?keys")),
  inStatement(program("kubectl|oc"), word("secrets?(?:/\\S+)?"), /\s(?:-o|--output)[\s=]*(?:ya?ml|json|go-template|custom-columns)/),
  inStatement(program("wg"), word("showconf|private-key|preshared-keys")),
  inStatement(program("aws"), word("get-secret-value|--with-decryption|aws_secret_access_key|aws_session_token")),
  inStatement(program("gcloud"), word("secrets"), word("access")),
  inStatement(program("gcloud"), word("print-(?:access|identity)-token")),
  inStatement(program("az"), word("secret"), word("show")),
  inStatement(program("az"), word("get-access-token")),
  inStatement(program("gh"), /^\s+auth\s+token\b/),
  // A variable that says what it holds.
  ({ text }) => /\b(?:printenv\s+|GetEnvironmentVariable\(\s*)\w*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|DATABASE_URL)/i.test(text),
  inStatement(program("vault"), word("read|get")),
  inStatement(program("pass"), word("show")),
  inStatement(program("reg"), word("save|export", "i"), /\bHK(?:LM|EY_LOCAL_MACHINE)\\(?:SAM|SECURITY)\b/i),
  inStatement(program("netsh"), /\bkey=clear\b/i),
  // What Windows signs in with by itself.
  ({ text }) => /\bDefaultPassword\b/i.test(text) && !/\b(?:reg\s+(?:add|delete)|(?:Set|New|Remove)-ItemProperty)\b/i.test(text),
);

/** What another host serves is no file of this one. */
const WEB_ADDRESS = /\bhttps?:\/\/[^\s'"`;|<>()]+/gi;

/**
 * Paths under the pseudo-filesystems that hold no secret: devices with nothing to read or overwrite (`</dev/null`,
 * `if=/dev/zero`, `--device /dev/dri`), a port to knock at (`> /dev/tcp/host/22`), the names of disks, kernel attributes,
 * and what `ps` shows of a process.
 */
const PLAIN_SYSTEM_PATHS =
  /\/dev\/(?:tcp|udp)\/[^\s"';|&<>()]+|\/dev\/(?:null|zero|full|u?random|std(?:in|out|err)|tty\w*|pts\/\d+|net\/tun|kvm|fuse|dri(?:\/\w+)?|snd(?:\/\w+)?|video\d+|nvidia[\w-]*|kfd)(?![\w./-])|\/dev\/disk(?:\/by-[a-z]+)?\/?(?![\w./-])|\/sys(?:\/(?!\.\.)[\w.:@*-]+)*\/?|\/proc\/(?:self|\d+)\/(?:status|stat|statm|limits|io|cmdline|comm|sched|cgroup|mounts|mountinfo|net\/\w+|oom_\w+|task|fd)\/?(?![\w./-])/g;

/** What stands beside the keys of SSH and may be read by anybody: public keys, known hosts and the client's settings. */
const PUBLIC_SSH_FILES = /[\\/](?:\.ssh[\\/](?:[\w.@-]+\.pub|known_hosts(?:\.old)?|config)|ssh[\\/]ssh_host_\w+_key\.pub)(?![\w./\\-])/gi;
/** Who may sign in or act as root is no secret either; changing that is another matter. */
const READING_STATEMENT =
  /(?:^|[;&|\n(]|-(?:c|Command)\s+["'])[ \t]*(?:sudo\s+)?(?:cat|head|tail|wc|[ef]?grep|less|awk|cut|nl|Get-Content|type)\s(?:[^;&|\n<>$\x60'"]|'[^'\n]*'|"[^"\n$\x60]*")*/gi;
const LISTS_WHO_MAY = /^["']?(?:\S*authorized_keys|\/etc\/sudoers(?:\.d(?:\/[^\s"']*)?)?)["']?$/;
const withoutListsOfWho = (statement: string) => statement.replace(/'[^'\n]*'|"[^"\n]*"|[^\s'"]+/g, (part) => LISTS_WHO_MAY.test(part) ? " " : part);

/** Tools that look after a disk are given its device, and print none of its contents. */
const DISK_CARE =
  /(?:^|[\s;&|(/])(?:fdisk|sfdisk|gdisk|parted|lsblk|blkid|smartctl|hdparm|mount|umount|findmnt|df|swapon|swapoff|growpart|resize2fs|xfs_growfs|e2fsck|fsck(?:\.\w+)?|tune2fs|pvresize|vgextend|lvextend|lvresize|nvme|udevadm|iostat)\s[^;&|\n]*/g;

/** Options and variables that tell a program which credential to sign in with. */
const CREDENTIAL_OPTIONS =
  /(?<=\s)--(?:env-file|kubeconfig|key|cert|cacert|identity-file|password-file|private-key|client-key|client-certificate|certificate-authority|defaults-file|defaults-extra-file|ssl-key|ssl-cert|ssl-ca|tlskey|tlscert|tlscacert|(?:key|cert|ca|fullchain)-file)(?:=|\s+)\S+|(?<=\s)--config(?:=|\s+)\S*rclone\.conf\b|\b(?:KUBECONFIG|PGPASSFILE|DOCKER_CONFIG|GOOGLE_APPLICATION_CREDENTIALS|AWS_SHARED_CREDENTIALS_FILE|AWS_CONFIG_FILE)=\S+/g;
/** What a search looks for and what `sed` puts in its place is text, not a file. */
const PATTERN_ARGUMENTS =
  /(['"])(?:(?<=(?:^|[\s;&|(])(?:[efz]?grep|rg)\s(?:-\S+\s+){0,8}['"])|(?=s[^\w\s\\])(?<=(?:^|[\s;&|(])sed\s(?:-\S+\s+){0,8}['"]))(?:[^'"\n$\x60]|\$(?!\())*\1/g;
const SSH_CLIENT = /(?:^|[\s;&|("'/])(?:ssh|scp|sftp|ssh-copy-id|autossh)(?:\.exe)?\s[^;&|\n]*/g;

/**
 * One statement of these programs, up to a separator, a substitution or a redirection: what follows those reads or
 * writes a file of its own. `opening` are the brackets it may stand in.
 */
function statementOf(programs: string, opening = ""): RegExp {
  return new RegExp(
    String.raw`(?:^|[;&|\n${opening}]|-(?:c|Command)\s+["'])[ \t]*(?:(?:if|then|do|else|while|until|!|sudo(?:\s+-[ugp]\s+(?![-\s])\S+|\s+-(?![ugp]\s+(?![-\s]))\S+)*)\s+)*(?:/(?:usr/)?s?bin/)?` +
    String.raw`(?:${programs})\s(?:[^;&|\n$<>\x60)]|\$(?!\())*`,
    "gi",
  );
}

/** Looks at a file from outside, changes who may open it, or makes a new key. */
const LOOKS_AT_FILE = statementOf(
  String.raw`test|\[\[?|stat|file|du|touch|mkdir|chmod|chown|chgrp|icacls|attrib|Test-Path|Get-Acl|Import-PfxCertificate|` +
  String.raw`ssh-add|ssh-keygen(?![^;&|\n]{0,2000}\s-p\s)|openssl\s+(?:x509|req|verify|crl|dhparam|genrsa|genpkey|ecparam)|` +
  String.raw`git\s+(?:status|check-ignore|ls-files|rm\s+(?:-\S+\s+)*--cached|commit\s+-\w*m)`,
  "(",
);
/** Prints the names it is given. Inside brackets they go to the program outside, and PowerShell hands on the file itself. */
const PRINTS_NAMES = statementOf(String.raw`ls|dir|echo|printf|find(?![^;&|\n]{0,2000}\s-(?:exec|ok|delete|fprint))|Get-(?:Child)?Item|gci|gi`);

/** Stages that hand on the lines they are given, cut or counted. Any other may open the files those lines name. */
const RESHAPES_LINES =
  /^\|\s*(?:sudo\s+)?(?:[ef]?grep|head|tail|sort|uniq|wc|[gm]?awk|sed|cut|tr|tee|less|more|column|findstr|\?|select|where|measure|f[tl]|(?:Select|Where|Sort|Measure)-Object|Format-\w+|Out-\w+|ConvertTo-\w+)(?=[\s|;&)"']|$)/i;

function goesToAnotherProgram(rest: string): boolean {
  let text = rest.replace(/^(?:>&\d|[^|;&\n])*/, "");
  while (/^\|(?!\|)/.test(text)) {
    if (!RESHAPES_LINES.test(text)) return true;
    text = text.slice(1).replace(/^[^|;&\n]*/, "");
  }
  return false;
}

/**
 * What these list or act on by its name is no file: services, processes, tasks, firewall rules, features, packages, events.
 * With the filters behind them (`Get-Service | Where-Object { $_.Name -like '*ssh*' }`), whose patterns are names as well.
 */
const HANDLES_BY_NAME = new RegExp(
  String.raw`(?:^|[;&|\n({=]|-(?:c|Command)\s+["'])[ \t]*` +
  String.raw`(?:(?:Get|Start|Stop|Restart|Set|Suspend|Resume|Wait|Enable|Disable|Unregister|Install|Uninstall|Add|Remove|Update|Find)-` +
  String.raw`(?:Service|Process|ScheduledTask|ScheduledTaskInfo|Net\w+|Windows(?:Feature|Capability|OptionalFeature)|EventLog|WinEvent|(?:Cim|Wmi)(?:Instance|Object)|` +
  String.raw`Package|AppxPackage|HotFix|Module|InstalledModule|Command|Local(?:User|Group|GroupMember)|SmbShare|Printer|PnpDevice|Disk|Volume|Counter|Website|WebAppPool|VM)|` +
  String.raw`winget|choco|scoop|tasklist|taskkill|sc(?:\.exe)?\s+query)\b[^|;{}\n]*(?:\|\s*(?:Where-Object|where|\?)(?=[\s{])(?:\s*\{[^{}\n]*\}|[^|;{}\n]*))*`,
  "gi",
);
/** A pattern of a name: with a dot, a slash or a colon it could be a file after all. */
const withoutNamePatterns = (statement: string) =>
  statement.replace(/(['"])[^'"\n]*\1|[^\s'"|;{}()]+/g, (part) => (/[*?]/.test(part) && !/[\\/:.]/.test(part) ? " " : part));

/** Loads a file of variables into the session, which shows them only when it is asked to. */
const LOADS_VARIABLES = statementOf(String.raw`source|\.`, "(");
const PRINTS_VARIABLES =
  /(?:^|[;&|\n(])[ \t]*(?:(?:printenv|env|set)[ \t]*(?=$|[;&|\n>)])|printenv\s|(?:declare|typeset|export)\s+-[px]\b)|\b(?:echo|printf)\s[^;&|\n]{0,1000}\$\{?\w/;

function withoutMereNames(command: string): string {
  const passes = (part: string, offset: number, whole: string) =>
    goesToAnotherProgram(whole.slice(offset + part.length, offset + part.length + 2_000)) ? part : " ; ";
  const text = command
    .replace(WEB_ADDRESS, " ")
    .replace(PUBLIC_SSH_FILES, " ")
    .replace(READING_STATEMENT, withoutListsOfWho)
    .replace(PLAIN_SYSTEM_PATHS, " ")
    // An ordinary folder in memory.
    .replace(/\/dev\/shm\b/g, "/tmp")
    .replace(DISK_CARE, (part) => part.replace(/\/dev\/[\w/-]+/g, " "))
    .replace(SSH_CLIENT, (part) => part.replace(/\s-i\s+\S+/g, " "))
    .replace(CREDENTIAL_OPTIONS, " ")
    .replace(PATTERN_ARGUMENTS, " ")
    .replace(HANDLES_BY_NAME, withoutNamePatterns)
    .replace(LOOKS_AT_FILE, passes)
    .replace(PRINTS_NAMES, passes);
  return PRINTS_VARIABLES.test(command) ? text : text.replace(LOADS_VARIABLES, " ; ");
}

/** A script on a file or in a document of its own: the lines of that document are commands. */
const RUNS_SCRIPT = /(?:^|[\s;&|(])(?:(?:ba|da|z|k|a)?sh|python[\d.]*|node|perl|ruby|php)\s+[^\s-]/;

/**
 * A POSIX command with the here-documents that count. One that only goes into a file or onto the screen is text, but
 * for the substitutions the shell still runs in it.
 */
function withLiveDocuments(command: string): string {
  const { commands, documents, expanded } = withoutHereDocuments(command);
  const written = !RUNS_SCRIPT.test(commands) && !documents.some((line) => line.startsWith("#!")) &&
    commands.split("\n").every((line) => {
      const start = line.search(/(?<!<)<<-?\s*["']?[\w.-]/);
      if (start < 0) return true;
      const pipe = line.indexOf("|", start);
      return /(?:^|[\s;&|(])(?:cat|tee)\s[^|]*$/.test(line.slice(0, start)) && (pipe < 0 || !goesToAnotherProgram(line.slice(pipe)));
    });
  return [commands, ...(written ? expanded.filter((line) => /\$\(|`/.test(line)) : documents)].join("\n");
}

const ENTERS_DIRECTORY = String.raw`(?:^|[;&|\n("])[ \t]*(?:cd|pushd|Set-Location)\s+(?:\/d\s+)?["']?`;
const ENTERED_DIRECTORY = new RegExp(String.raw`${ENTERS_DIRECTORY}([^\s"';&|]+)["']?([\s\S]*)`, "i");
const ENTERING = new RegExp(String.raw`${ENTERS_DIRECTORY}[^\s"';&|]+`, "gi");

/** `powerShellProgram` says a Windows command is a PowerShell program itself, which no cmd.exe reads first. */
export function readsSecret(command: string, operatingSystem: string, powerShellProgram = false): boolean {
  if (asksSecretStore(commandText(command, operatingSystem))) return true;
  const windows = operatingSystem.toUpperCase() === "WINDOWS";
  const opened = withoutMereNames(windows ? withoutPowerShellMembers(command, powerShellProgram) : withLiveDocuments(command));
  if (commandMentionsSensitivePath(opened.replace(ENTERING, " ; "), operatingSystem)) return true;
  // `cd /etc && cat shadow` names the file in two parts.
  const entered = ENTERED_DIRECTORY.exec(opened);
  return entered !== null &&
    entered[2]!.split(/[\s;&|'"]+/).some((name) => /^[^-/\\]/.test(name) && isSensitiveRemotePath(`${entered[1]}/${name}`, operatingSystem));
}
