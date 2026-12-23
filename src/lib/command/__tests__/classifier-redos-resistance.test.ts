import { describe, expect, it } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";
import { windowsPowerShellCommand } from "@/lib/command/template-command";
import { powershell } from "./everyday-commands";

function timedMs(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

describe("command risk classifier & sensitive-path ReDoS resistance", () => {
  it("stays fast on exponential rm -rf backtracking payloads (formerly hung >20s)", () => {
    const payload = `rm -${"rf ".repeat(3_000)}safe-target`;
    const elapsed = timedMs(() => {
      const res = classifyCommandRisk(payload, "LINUX");
      expect(res.level).toBe("high");
      expect(res.denylisted).toBe(false);
    });
    expect(elapsed).toBeLessThan(500);

    // Still catches real destructive rm variants including multi-flag and --no-preserve-root.
    for (const bad of [
      "rm -rf /",
      "sudo rm -r -f /etc/*",
      "rm -v -r --no-preserve-root /",
      "rm -rf ~/*",
    ]) {
      const res = classifyCommandRisk(bad, "LINUX");
      expect(res.level, bad).toBe("critical");
      expect(res.denylisted, bad).toBe(true);
      expect(res.reasons, bad).toContain("critical.destructive_rm_root");
    }
    // Specific file under /etc is high (not critical root wipe).
    const specific = classifyCommandRisk("rm -rf /etc/foo.conf", "LINUX");
    expect(specific.denylisted).toBe(false);
    expect(specific.level).toBe("high");
  });

  it("stays fast on Remove-Item -Recurse and catches real Windows root wipes", () => {
    const payload = `Remove-Item ${"-Recurse ".repeat(1_000)}C:\\data\\ok`;
    const elapsed = timedMs(() => {
      const res = classifyCommandRisk(payload, "WINDOWS");
      expect(res.level).toBe("high");
      expect(res.denylisted).toBe(false);
    });
    expect(elapsed).toBeLessThan(500);

    for (const bad of [
      "Remove-Item -Recurse C:\\",
      "Remove-Item -Force -Recurse C:\\*",
      "rd /s /q C:\\",
      "format C:",
      "diskpart",
    ]) {
      const res = classifyCommandRisk(bad, "WINDOWS");
      expect(res.level, bad).toBe("critical");
      expect(res.denylisted, bad).toBe(true);
      expect(res.reasons, bad).toContain(/^(?:format|diskpart)/.test(bad) ? "critical.windows_destructive" : "critical.destructive_rm_root");
    }
  });

  it("stays fast on repeated statement heads and interactive-top lookahead payloads", () => {
    const payloads = [
      "dd ".repeat(3_000),
      "iptables ".repeat(1_000),
      "crontab ".repeat(1_000),
      "curl ".repeat(2_000) + "| cat",
      "base64 -d ".repeat(1_000) + "| cat",
      "pwsh ".repeat(1_500) + "Get-Date",
      "top ".repeat(2_000),
      "top -b ".repeat(1_000) + "x",
      "find ".repeat(2_000) + "/var/log",
      "tar ".repeat(2_000) + "-tf a.tar",
      "git ".repeat(2_000) + "status",
      "tail ".repeat(2_000) + "/var/log/syslog",
      ...["\n", ";", "| sh ", "<<a\n", "[", "{", "{a,b}", "rm(", "rmSync(", "print ", "cd a;", "UPDATE a ", "$'\\x", "/proc/1/", "https://a ", "sudo -u ", "sh -x ", "cat ", "<<", "ls ", "if ", "ssh -i ", "--key ", "sudo -a ", " ", "\t", "'", "echo ", "find ", "grep -a ", "source ", "ls | grep ", "ufw delete ", " -A INPUT ", "add rule ", "DROP TABLE", "rm * ", "dir | rm x|", "wget x.sh;sh x.sh;", "kill -9 ", "Get-Process | ", "Stop-Process ", "-Restart ", "wmic os ", "Get-NetFirewallRule | ", "Remove-NetFirewallRule ", "curl a | sudo -a ", "| env A=1 ", "| xargs -a ", "| (cd a ", "| su a ", "redis-cli --scan ", "KEYS * | ", "sed -i ", "dhclient -r ", "ipconfig /release ", "/etc/vcontrolhub/", "$_.Delete( "].map((unit) => unit.repeat(10_000 / unit.length)),
    ];
    for (const payload of payloads) for (const system of ["LINUX", "WINDOWS"]) {
      const elapsed = timedMs(() => {
        classifyCommandRisk(payload, system);
      });
      expect(elapsed, `${system} ${payload.slice(0, 32)}`).toBeLessThan(500);
    }
    expect(classifyCommandRisk("top -b -n 1", "LINUX").level).toBe("low");
    expect(classifyCommandRisk("top", "LINUX").level).toBe("medium");
    expect(classifyCommandRisk("top -b -n 1; top", "LINUX").level).toBe("medium");
  });

  it("stays fast on adversarial glob words and 10 KB non-delimited tokens in sensitive-paths", () => {
    const adversarialGlobs = [
      `${"*e".repeat(60)}*z`,
      `/${"a*".repeat(40)}z`,
      `ls ${"*e*e*e*e*e*e*e*e*e*e*z ".repeat(400)}`,
      `echo ${"a".repeat(10_000)}`,
      `echo ${".a".repeat(5_000)}`,
    ];
    for (const cmd of adversarialGlobs) {
      const elapsed = timedMs(() => {
        expect(commandMentionsSensitivePath(cmd)).toBe(false);
      });
      expect(elapsed, cmd.slice(0, 32)).toBeLessThan(500);
    }

    // Positive sensitive-path detections remain intact (globs, quoting, Windows, dotfiles).
    expect(commandMentionsSensitivePath("cat /etc/shado?")).toBe(true);
    expect(commandMentionsSensitivePath("cat /etc/[s]hadow")).toBe(true);
    expect(commandMentionsSensitivePath("cat /root/.ss?/id_*")).toBe(true);
    expect(commandMentionsSensitivePath("cat /etc/'sh'adow")).toBe(true);
    expect(commandMentionsSensitivePath("cat --file=/etc/shadow")).toBe(true);
    expect(commandMentionsSensitivePath("cat .env.production")).toBe(true);
    expect(commandMentionsSensitivePath("cat foo(.ssh/id_rsa)")).toBe(true);
    expect(commandMentionsSensitivePath("type C:\\Windows\\System32\\config\\SAM")).toBe(true);
    // Benign log globs must not false-positive.
    expect(commandMentionsSensitivePath("cat /var/log/*.log")).toBe(false);
  });

  it("stays fast on deep and long PowerShell programs whose member names it reads", () => {
    const programs = ["(", "$(", "{", "$h[", "$x.Key ", "$x.a", ".a", "'a'", "\"$(", "\"a", "${a", "`$", "$_.Key }", "(Get-Date).ToString('o')."]
      .map((unit) => unit.repeat(10_000 / unit.length));
    for (const program of programs) for (const command of [powershell(program), windowsPowerShellCommand(program)]) {
      const elapsed = timedMs(() => {
        classifyCommandRisk(command, "WINDOWS");
      });
      expect(elapsed, program.slice(0, 32)).toBeLessThan(500);
    }
  });
});
