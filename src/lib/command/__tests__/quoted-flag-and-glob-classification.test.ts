import { describe, expect, it } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import {
  commandMentionsSensitivePath,
  isSensitiveRemotePath,
} from "@/lib/command/sensitive-paths";

describe("quoting, escapes and wildcards in a command", () => {
  describe("classification", () => {
    it("judges a quoted or escaped option or program by what it is", () => {
      for (const cmd of ["find /srv/www -de''lete", "find /srv/www -dele\\te", "r''m -rf /srv/app", "\\rm -rf /srv/app"]) {
        expect(classifyCommandRisk(cmd, "LINUX").reasons, cmd).toContain("high.recursive_deletion");
      }
      for (const cmd of ["find /tmp -ex''ec touch /tmp/x {} +", "rg --p''re=rm -l x /srv", "sort '-o' /srv/app/config.yml /dev/null"]) {
        expect(classifyCommandRisk(cmd, "LINUX").level, cmd).toBe("medium");
      }
      // Quotes around the value of an option hide nothing.
      for (const cmd of ["docker ps --format='{{.Names}}'", "git log --format='%h %s'", "ps -eo pid,cmd --sort='-%cpu'"]) {
        expect(classifyCommandRisk(cmd, "LINUX").level, cmd).toBe("low");
      }

      const criticalRoot = classifyCommandRisk("rm '-rf' /", "LINUX");
      expect(criticalRoot.level).toBe("critical");
      expect(criticalRoot.denylisted).toBe(true);
    });

    it("blocks sensitive-path globs, quoted paths, dot-dot traversals, and agent/gateway secrets", () => {
      const secretReads = [
        "cat /etc/shado?",
        "cat /etc/[s]hadow",
        "cat /root/.ss?/id_*",
        "cat /*/shadow",
        "cat /tmp/../etc/shadow",
        "cat /etc/'sh'adow",
        "cat /etc/vcontrolhub-direct.env",
        "cat /opt/vcontrolhub-agent/agent.py",
        "tail -n 50 /etc/shadow",
      ];
      for (const cmd of secretReads) {
        expect(commandMentionsSensitivePath(cmd), `sensitive path missed: ${cmd}`).toBe(true);
        const res = classifyCommandRisk(cmd, "LINUX");
        expect(["high", "critical"], `unexpected level for ${cmd}: ${res.level}`).toContain(res.level);
      }

      expect(isSensitiveRemotePath("/tmp/../etc/shadow")).toBe(true);
      expect(isSensitiveRemotePath("/etc/vcontrolhub-direct.env")).toBe(true);
      expect(isSensitiveRemotePath("/opt/vcontrolhub-agent/token")).toBe(true);
      expect(isSensitiveRemotePath("C:\\ProgramData\\VControlHub\\agent.env")).toBe(true);
    });

    it("reads PowerShell's Unicode dashes as the start of a parameter", () => {
      for (const dash of ["\u2013", "\u2014", "\u2015"]) {
        const cmd = `Get-WmiObject Win32_Process ${dash}ComputerName dc01`;
        expect(classifyCommandRisk(cmd, "WINDOWS").level, `dash U+${dash.codePointAt(0)?.toString(16)}`).toBe("medium");
      }
    });

    it("preserves low risk for normal benign read-only commands and non-sensitive globs", () => {
      const benignLinux = [
        "tail -n 50 /var/log/nginx/*.log",
        'find /var/log -name "*.log"',
        "git status",
        "ls -la /srv/app",
      ];
      for (const cmd of benignLinux) {
        expect(commandMentionsSensitivePath(cmd), `false positive sensitive path: ${cmd}`).toBe(false);
        const res = classifyCommandRisk(cmd, "LINUX");
        expect(res.level, `expected low risk for: ${cmd}`).toBe("low");
      }

      const benignWin = classifyCommandRisk("powershell -NoProfile -c Get-Process", "WINDOWS");
      expect(benignWin.level).toBe("low");
    });
  });
});
