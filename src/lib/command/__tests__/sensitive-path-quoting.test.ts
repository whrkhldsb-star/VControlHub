import { describe, expect, it } from "vitest";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";
import { windowsPowerShellCommand } from "@/lib/command/template-command";
import { powershell } from "./everyday-commands";

describe("shell quoting in sensitive path assessments", () => {
  it.each([
    "python3 -I -c 'def out(**k): pass'",
    "grep -E 'a{1,3}' /var/log/app.log",
    'grep -F "**" /var/log/app.log',
    String.raw`grep -F \*\* /var/log/app.log`,
    "ls /var/log/'**'/*.log", "cat '/etc/shado?'", "find /var/log -name '*.log'",
  ])("does not interpret literal code or search patterns as shell expansion: %s", command => {
    expect(commandMentionsSensitivePath(command)).toBe(false);
    expect(classifyCommandRisk(command).sensitivePath).toBe(false);
  });

  it.each([
    "cat '/etc/shadow'", "cat /etc/'sh'adow", "cat /etc/shado?", "cat **",
    "cat '/etc/shado?' /etc/shado?", "cat --file='/etc/shado?' --file=/etc/'shado'?",
    "cat '/etc/'{shadow,gshadow}",
    "find /etc -iname 'shado?' -exec cat {} +", "rg --glob='*.pe?' text", "rg -g'*.pe?' text",
  ])("still checks literal paths and active expansion, even after an identical quoted word: %s", command => {
    expect(classifyCommandRisk(command).reasons).toContain("high.sensitive_path");
  });

  it("retains conservative wildcard checks for Windows cmdlets", () => {
    expect(classifyCommandRisk("Get-Content '**'", "WINDOWS").sensitivePath).toBe(true);
  });
});

it.each([
  // Braces that a shell expands, against braces, brackets and words that name no file.
  ["cat /etc/{passwd,shadow}", true],
  ["cat /etc/shad{o..o}w", true],
  ["cat ~/.ss{h,x}/id_rsa", true],
  ["cat /etc/[]s]hadow", true],
  ["cat {a,{b,.env}}", true],
  ["rg -g '*.{pem,txt}' x /srv", true],
  ["rg -g '**/*.pem' x /srv", true],
  ["rg -g '**/*.ts' x /srv", false],
  ["cp nginx.conf{,.bak}", false],
  ["mkdir -p /srv/{app,data,logs}", false],
  ["for i in {1..5}; do echo $i; done", false],
  ["find /var/log -name '*.log' -exec gzip {} +", false],
  ["echo ${HOME}/x", false],
  ["f() { echo hi; }; f", false],
  ["docker ps --format={{.Names}}", false],
  ["[ -f /etc/nginx/nginx.conf ] && echo yes", false],
  ["ip addr add 10.0.0.2/24 dev eth0", false],
  ["npm ci --omit=dev", false],
  ["ls server*", false],
  ["cat .en*", true],
  ["cat id_*", true],
  ["cp .env.example .env.sample", false],
])("reads the shell syntax of %s", (command, sensitive) => {
  expect(commandMentionsSensitivePath(command)).toBe(sensitive);
});

it.each([
  ["Get-Service | Where-Object { $_.Status -eq 'Stopped' } | Start-Service", false],
  ["Get-WinEvent -FilterHashtable @{LogName='System';ID=1074}", false],
  ["Get-ChildItem C:\\certs | Where-Object { $_.Name -like '*.pfx' }", true],
])("takes braces for a script block in PowerShell: %s", (command, sensitive) => {
  expect(commandMentionsSensitivePath(command, "WINDOWS")).toBe(sensitive);
});

describe("key files beside the member names of PowerShell", () => {
  it.each([
    ["WINDOWS", "Get-Content server.key"], ["WINDOWS", "gc C:\\certs\\server.key"], ["WINDOWS", "type server.key"], ["WINDOWS", 'Get-Content "$name.key"'],
    ["WINDOWS", 'Get-Content "$($n).key"'], ["WINDOWS", 'Get-Content "$_.key"'], ["WINDOWS", "Get-Content $dir\\server.key"], ["WINDOWS", "Get-Content $env:USERPROFILE\\server.key"],
    // A POSIX shell puts the value in and keeps the rest of the word.
    ["LINUX", "cat $f.key"], ["LINUX", "cat ${name}.key"], ["LINUX", 'cat "$HOME/server.key"'], ["LINUX", "cat $_.key"],
  ])("on %s reads the key file in %j", (system, command) => {
    expect(classifyCommandRisk(command, system).reasons).toContain("high.sensitive_path");
  });

  /** As the hub asks for it, `\"` standing for a quote inside, and as the platform encodes a line. */
  const forms = (program: string) => [powershell(program.replaceAll('"', '\\"')), windowsPowerShellCommand(program)];

  it.each([
    "Get-Content server.key", "Get-Content 'server.key'", "Get-Content '$name.key'", "Get-Content abc$name.key", "Get-Content `$name.key", "Get-Content $dir\\server.key",
    "Get-Content $env:USERPROFILE\\server.key", "Get-Content (Get-Item C:\\certs\\server.key).FullName", "(Get-Item C:\\certs\\server.key).OpenText().ReadToEnd()",
    "$h.GetEnumerator() | % { $_.Key }; Get-Content C:\\certs\\server.key",
    // An expandable string: the variable is put in and what follows it is text.
    'Get-Content "$name.key"', 'Get-Content "$($n).key"', 'Get-Content "$_.key"', 'Get-Content " $name.key "', 'Get-Content "$("x") $name.key"', "Get-Content \"$('a\"b') $name.key\"",
    // Quotation marks PowerShell takes for quotes as well.
    "Get-Content \u201c $name.key \u201d", "Get-Content \u2018 $name.key \u2019",
  ])("in PowerShell reads the key file in %j", (program) => {
    for (const command of forms(program)) expect(classifyCommandRisk(command, "WINDOWS").reasons, command).toContain("high.sensitive_path");
  });

  it.each([
    // Outside PowerShell's quotes cmd.exe, or the shell an SSH server starts, reads the words.
    ["WINDOWS", "Get-Content $f.key"], ["WINDOWS", "$h.GetEnumerator() | ForEach-Object { $_.Key }"], ["LINUX", "pwsh -c 'Get-Content $f.key'"],
    // cmd.exe expands its variables inside the quotes too, and can put quotes in that way.
    ["WINDOWS", powershell("Get-Content %CMDCMDLINE:~17,1% $name.key %CMDCMDLINE:~17,1%")], ["WINDOWS", powershell("Get-Content !Q! $name.key !Q!")],
    // A comment is not looked into.
    ["WINDOWS", powershell("Get-Content $name.key # it's")], ["WINDOWS", windowsPowerShellCommand("Get-Content $name.key <# it's #>")],
  ])("keeps the answer on %s where it cannot be sure how the words are read: %j", (system, command) => {
    expect(classifyCommandRisk(command, system).reasons).toContain("high.sensitive_path");
  });
});
