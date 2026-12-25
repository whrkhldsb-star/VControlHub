import { describe, expect, it } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";

describe("wildcards, sudo options and program paths that hide what runs", () => {
  it.each([
    "find /srv/data -dele?e",
    "find /srv/data -exe[c] id {} +",
    "find /srv/data -del*",
    "find /srv/data *",
    "find /srv/data ?elete",
    "find /srv/data [-]delete",
    "find /srv/data ''*",
    "find /srv/data ''{a,-delete}",
    "rg foo *",
    "sudo -u * ls",
    "sudo -u ? ls",
    "sudo -u [r]* ls /var/www",
    "sudo -u {root,sh} ls",
    "sudo -s ls",
    "sudo -i ls",
    "sudo -e /etc/hosts",
    "sudo -E ls /var/log",
    "./ls -la /srv/app",
    "/home/user/bin/tail -n 10 /var/log/app.log",
  ])("does not rate %s as a read", (command) => {
    expect(classifyCommandRisk(command, "LINUX").level).toBe("medium");
  });

  it("judges what a renamed shell is given", () => {
    expect(classifyCommandRisk('/tmp/cat -c "r\\m -rf /srv/app"', "LINUX").reasons).toContain("high.recursive_deletion");
  });

  it("keeps a plain sudo with a literal user name at medium", () => {
    expect(classifyCommandRisk("sudo -n -u postgres ls /var/log", "LINUX").level).toBe("medium");
  });

  it.each([
    "/usr/bin/ls -la /srv/app",
    "/bin/cat /var/log/app.log",
    'find /var/log -name "*.log"',
    "tail -n 50 /var/log/nginx/*.log",
    "ls *.log",
    "cat *.conf",
  ])("rates %s as a read", (command) => {
    expect(classifyCommandRisk(command, "LINUX").level).toBe("low");
  });
});
