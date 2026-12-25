import { describe, expect, it } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";

describe("options that run code, write a file or change the host", () => {
  it.each([
    "find /tmp -fprintf /etc/cron.d/pwn '* * * * * root id\\n'",
    "find /tmp -fprint0 /tmp/out",
    "sort -o /etc/crontab /tmp/in",
    "sort --output=/etc/crontab /tmp/in",
    "sort --compress-program=sh /tmp/in",
    "git -c core.sshCommand='sh -c id' status",
    "git --exec-path=/tmp status",
    "git branch -D main",
    "git push --force origin main",
    "date -s '2020-01-01'",
    "hostname evil-host",
    "dmesg -C",
    "journalctl --vacuum-size=1M",
    "tar --to-command=sh -xf archive.tar",
    "tar --checkpoint-action=exec=sh -xf archive.tar",
    "zip -TT 'sh -c id' out.zip file.txt",
    "certbot renew --deploy-hook 'id'",
  ])("rates %s as a change", (command) => {
    expect(classifyCommandRisk(command, "LINUX").level).toBe("medium");
  });

  it("denylists what a git alias would destroy", () => {
    expect(classifyCommandRisk("git -c alias.x='!rm -rf --no-preserve-root /' x", "LINUX")).toMatchObject({ level: "critical", denylisted: true });
  });

  it.each([
    "date -u",
    "hostname -f",
    "sort -u /var/log/syslog",
    "ip -br addr show",
    "ip route show",
    "ifconfig eth0",
    "route -n",
    "dmesg -T",
    "journalctl -u nginx -n 50 --no-pager",
    "git status",
    "git log -n 5",
  ])("rates %s as a read", (command) => {
    expect(classifyCommandRisk(command, "LINUX").level).toBe("low");
  });

  it.each([
    'powershell -NoProfile -Command Get-Date (Invoke-Expression "whoami")',
    "Get-Date (Remove-Item C:\\temp\\test.txt)",
    "Get-Service @splat",
    "Get-Process { Stop-Process -Id 1 }",
    "Get-Date $env:TEMP",
  ])("does not rate %s as a read on Windows", (command) => {
    expect(classifyCommandRisk(command, "WINDOWS").level).not.toBe("low");
    expect(classifyCommandRisk("Get-Service nginx", "WINDOWS").level).toBe("low");
  });
});
