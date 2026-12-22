import { describe, expect, it } from "vitest";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";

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
