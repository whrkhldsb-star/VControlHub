import { describe, expect, it } from "vitest";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { readTemplateCommand, windowsPowerShellCommand } from "@/lib/command/template-command";
import { ValidationError } from "@/lib/errors";
import { serviceCommand } from "@/lib/ssh/os-dialect";
import { buildServiceCommand, reloadServiceCommand, type ServiceHost } from "../commands";
import { SERVICE_ACTIONS } from "../types";

const linux: ServiceHost = { operatingSystem: "LINUX", osDialect: null, username: "deploy" };
const root: ServiceHost = { ...linux, username: "root" };
const windows: ServiceHost = { operatingSystem: "WINDOWS", osDialect: null, username: "Administrator" };
const alpine: ServiceHost = { ...linux, osDialect: JSON.stringify({ packageManager: "apk", serviceManager: "openrc", sudoPattern: "sudo -n" }) };

/** The text the approval card, the task center and the classifier read. */
const typed = (command: string) => readTemplateCommand(command) ?? command;

describe("the service command builder", () => {
  it("builds systemctl with sudo for a login that is not root, and without it for root", () => {
    expect(buildServiceCommand(linux, "restart", "nginx.service")).toEqual({ command: "sudo -n systemctl restart -- nginx.service", title: "Restart service: nginx.service" });
    expect(buildServiceCommand(root, "disable", "nginx.service").command).toBe("systemctl disable -- nginx.service");
  });

  it("reloads a service by the name people write, without sudo for root, and restarts it where there is no reload", () => {
    expect(reloadServiceCommand(root, "nginx")).toMatch(/^systemctl reload -- nginx\.service \|\| /);
    expect(reloadServiceCommand(root, "nginx")).not.toContain("sudo");
    expect(reloadServiceCommand(linux, "php8.2-fpm")).toMatch(/^sudo -n systemctl reload -- php8\.2-fpm\.service \|\| /);
    expect(reloadServiceCommand(alpine, "nginx")).toBe("sudo -n rc-service nginx restart");
  });

  it("never reloads a unit of another type: its restart would be the machine's", () => {
    for (const unit of ["reboot.target", "ssh.socket", "-x"]) expect(() => reloadServiceCommand(root, unit), unit).toThrow(ValidationError);
  });

  it("quotes a unit name with systemd's escapes, and keeps template instances", () => {
    expect(buildServiceCommand(root, "restart", "systemd-fsck@dev-disk-by\\x2duuid-5b8e.service").command)
      .toBe("systemctl restart -- 'systemd-fsck@dev-disk-by\\x2duuid-5b8e.service'");
    expect(buildServiceCommand(root, "start", "getty@tty1.service").command).toBe("systemctl start -- getty@tty1.service");
    expect(serviceCommand("systemd", "status", "a\\x2db.service")).toBe("systemctl status --no-pager -l -- 'a\\x2db.service'");
  });

  it("sends a Windows action as an encoded PowerShell line that reads as the line", () => {
    const { command, title } = buildServiceCommand(windows, "stop", "MSSQL$SQLEXPRESS");
    expect(command.startsWith("powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ")).toBe(true);
    expect(command).not.toContain("MSSQL");
    expect(typed(command)).toBe("Stop-Service -Name 'MSSQL$SQLEXPRESS'");
    expect(title).toBe("Stop service: MSSQL$SQLEXPRESS");
    expect(typed(buildServiceCommand(windows, "enable", "Apache2.4").command)).toBe("Set-Service -Name 'Apache2.4' -StartupType Automatic");
    expect(typed(buildServiceCommand(windows, "disable", "Tomcat (9)").command)).toBe("Set-Service -Name 'Tomcat (9)' -StartupType Manual");
  });

  it("starts again the dependents a Windows restart stopped", () => {
    expect(typed(buildServiceCommand(windows, "restart", "W3SVC").command)).toBe(
      "$running = @(Get-Service -Name 'W3SVC' -DependentServices | Where-Object Status -eq 'Running'); Restart-Service -Name 'W3SVC' -Force; $running | Start-Service");
  });

  it.each([
    ["LINUX", "nginx; reboot"], ["LINUX", "$(id).service"], ["LINUX", "-x.service"], ["LINUX", "ng*.service"], ["LINUX", "a b.service"],
    ["LINUX", "reboot.target"], ["LINUX", "a\\b.service"], ["LINUX", "nginx.service\nreboot"],
    ["WINDOWS", "it's"], ["WINDOWS", "Sql‘x"], ["WINDOWS", "W3*"], ["WINDOWS", "a[1]"], ["WINDOWS", "a\nb"], ["WINDOWS", "C:\\x"], ["WINDOWS", " lead"], ["WINDOWS", "a\"b"],
  ])("refuses the %s name %j with a sentence", (operatingSystem, name) => {
    const host = operatingSystem === "WINDOWS" ? windows : linux;
    expect(() => buildServiceCommand(host, "restart", name)).toThrow(ValidationError);
  });

  it("refuses the platform's own Agent and a service manager it does not know", () => {
    expect(() => buildServiceCommand(linux, "restart", "vch-agent.service")).toThrow(ValidationError);
    expect(() => buildServiceCommand(windows, "restart", "VControlHubAgent")).toThrow(ValidationError);
    expect(() => buildServiceCommand(alpine, "restart", "nginx.service")).toThrow(ValidationError);
  });

  it("never reads a PowerShell line it did not build exactly", () => {
    const line = windowsPowerShellCommand("Start-Service -Name 'x'");
    expect(readTemplateCommand(`${line}AAAA`)).toBeNull();
    expect(() => windowsPowerShellCommand("a\nb")).toThrow(RangeError);
  });
});

describe("what the builder's commands ask", () => {
  it("asks nobody for an everyday action, on either system", () => {
    for (const action of SERVICE_ACTIONS) {
      expect(classifyCommandRisk(buildServiceCommand(linux, action, "nginx.service").command, "LINUX").level).toBe("medium");
      expect(classifyCommandRisk(buildServiceCommand(windows, action, "MSSQL$SQLEXPRESS").command, "WINDOWS").level).toBe("medium");
    }
    expect(classifyCommandRisk(buildServiceCommand(linux, "restart", "ssh.service").command, "LINUX").level).toBe("medium");
    expect(classifyCommandRisk(buildServiceCommand(windows, "restart", "TermService").command, "WINDOWS").level).toBe("medium");
  });

  it("asks a person before the way in is stopped or no longer starts", () => {
    for (const name of ["ssh.service", "sshd.service", "NetworkManager.service"]) {
      expect(classifyCommandRisk(buildServiceCommand(linux, "stop", name).command, "LINUX").level).toBe("high");
      expect(classifyCommandRisk(buildServiceCommand(linux, "disable", name).command, "LINUX").level).toBe("high");
    }
    for (const name of ["sshd", "TermService", "WinRM"]) {
      expect(classifyCommandRisk(buildServiceCommand(windows, "stop", name).command, "WINDOWS").level).toBe("high");
      expect(classifyCommandRisk(buildServiceCommand(windows, "disable", name).command, "WINDOWS").level).toBe("high");
    }
  });
});
