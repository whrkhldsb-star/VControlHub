import { describe, expect, it } from "vitest";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath, isSensitiveRemotePath } from "@/lib/command/sensitive-paths";
import { windowsPowerShellCommand } from "@/lib/command/template-command";
import { powershell } from "./everyday-commands";

const r = String.raw;

describe("R3 Opus Half A: Windows sensitive-path classification", () => {
  it.each([
    // PowerShell expands wildcards in every component; backslashes are separators, not escapes.
    r`Get-Content C:\Users\bob\.ss?\id_rs?`,
    r`Get-Content "C:\Users\bob\.ss?\id_rs?"`,
    r`type C:\Users\bob\.s*\id_*`,
    r`Get-Content C:\Users\bob\.a?s\credentials`,
    r`Get-Content C:\ProgramData\ssh\ssh_host_ed25519_ke?`,
    r`Get-Content C:\ProgramData\s?h\ssh_host_ed25519_key`,
    r`Get-Content C:\ProgramData\vcontrolhu?\agent.json`,
    r`Get-Content -Path:C:\ProgramData\vcontrolhu?\agent.json`,
    r`Get-Content C:\app\.en?`,
    r`Get-Content C:\app\*.pe?`,
    r`Get-Content C:\Users\bob\AppData\Roaming\Microsoft\Windows\PowerShell\PSReadLine\ConsoleHost_histor?.txt`,
    // Drive-less and relative paths resolve on the system drive.
    r`Get-Content \ProgramData\ssh\ssh_host_ed25519_key`,
    r`Get-Content /ProgramData/ssh/ssh_host_ed25519_key`,
    r`Get-Content ..\..\ProgramData\ssh\ssh_host_ed25519_key`,
    r`Get-Content \ProgramData\vcontrolhub\agent.json`,
    r`Get-Content \inetpub\wwwroot\web.config`,
    // Win32 aliases: trailing dots/spaces and 8.3 short names.
    r`Get-Content C:\ProgramData\ssh.\ssh_host_ed25519_key`,
    r`Get-Content "C:\ProgramData\vcontrolhub \agent.json"`,
    r`Get-Content C:\ProgramData\vcontrolhub.\agent.json`,
    r`Get-Content C:\PROGRA~3\vcontrolhub\agent.json`,
  ])("never classifies a Windows credential read as low risk: %s", (command) => {
    const assessment = classifyCommandRisk(command, "WINDOWS");
    expect(assessment.sensitivePath).toBe(true);
    expect(assessment.level).toBe("high");
  });

  it.each([
    r`Get-Content C:\logs\app.log -Tail 50`,
    r`Get-ChildItem C:\logs\*.log`,
    r`Get-ChildItem C:\Users\bob\Documents\*`,
    r`Get-ChildItem C:\Users\*`,
    r`dir C:\inetpub\logs\*`,
    r`Get-Content D:\data\export-2026-*.csv`,
    r`Get-Content C:\Windows\System32\drivers\etc\hosts`,
    r`Get-ChildItem -Path C:\Windows\Temp\*.tmp`,
    r`Get-Service nginx`,
  ])("keeps ordinary Windows reads low risk: %s", (command) => {
    const assessment = classifyCommandRisk(command, "WINDOWS");
    expect(assessment.sensitivePath).toBe(false);
    expect(assessment.level).toBe("low");
  });

  it("recognizes Windows path aliases outside the command classifier", () => {
    expect(isSensitiveRemotePath(r`\ProgramData\ssh\ssh_host_ed25519_key`)).toBe(true);
    expect(isSensitiveRemotePath(r`\\?\C:\ProgramData\vcontrolhub\agent.json`)).toBe(true);
    expect(isSensitiveRemotePath(r`\\localhost\c$\ProgramData\vcontrolhub\agent.json`)).toBe(true);
    expect(isSensitiveRemotePath("/ProgramData/vcontrolhub./agent.json")).toBe(true);
    expect(isSensitiveRemotePath(r`C:\Users\bob\.SSH.\config`)).toBe(true);
    expect(isSensitiveRemotePath(r`C:\Users\bob\Desktop\notes.txt`)).toBe(false);
    expect(isSensitiveRemotePath("/etc/ssh/ssh_host_rsa_key.pub")).toBe(false);
  });
});

describe("R3 Opus Half A: absolute glob paths outside the canonical probe directories", () => {
  it.each([
    "cat /home/bob/.ss?/id_rs?",
    "cat /home/bob/.a?s/credentials",
    "cat /home/bob/.kub?/config",
    "cat /home/*/.bash_histor?",
    "cat /opt/app/*.pe?",
    "cat /opt/app/conf/server.ke?",
    "cat /var/www/.git-credential?",
    "cat /data/backup/terraform.tfstat?",
    "cat /etc/s?doers.d/90-cloud-init-users",
    "cat /r?n/secrets/db",
    "cat /srv/.config/gclou?/credentials.db",
  ])("flags %s", (command) => {
    expect(commandMentionsSensitivePath(command)).toBe(true);
    expect(classifyCommandRisk(command).level).toBe("high");
  });

  it.each([
    "ls /var/log/*",
    "cat /var/log/app/*.log",
    "grep error /var/log/*.log",
    "cat /srv/app/config/*.yml",
    "cat /home/bob/*",
    "du -sh /var/*",
    "ls /etc/nginx/conf.d/*.conf",
    "cat '/etc/shado?'",
    "ls /var/log/'**'/*.log",
  ])("keeps %s low risk", (command) => {
    expect(commandMentionsSensitivePath(command)).toBe(false);
    expect(classifyCommandRisk(command).level).toBe("low");
  });
});

describe("member names in PowerShell", () => {
  /** What an assistant ran to see which addresses three processes talk to, in the form the hub asks for. */
  const CONNECTION_WATCH = powershell(
    "$ErrorActionPreference='SilentlyContinue'; $seen=@{}; for($i=0;$i -lt 75;$i++){ Get-NetTCPConnection -RemotePort 443 | Where-Object { $_.OwningProcess -in 18208,6068,10136 } | " +
    "ForEach-Object { $k=''+$_.OwningProcess+' '+$_.RemoteAddress+' '+$_.State; if(-not $seen[$k]){ $seen[$k]=(Get-Date).ToUniversalTime().ToString('HH:mm:ss') } }; Start-Sleep -Milliseconds 700 }; " +
    "'connections of the plugin processes'; $seen.GetEnumerator() | Sort-Object Value | ForEach-Object { $_.Value + ' ' + $_.Key }; 'end ' + (Get-Date).ToUniversalTime().ToString('o')",
  );

  it("rates a script that prints the members of its values by what it does", () => {
    expect(classifyCommandRisk(CONNECTION_WATCH, "WINDOWS")).toMatchObject({ level: "medium", sensitivePath: false, reasons: ["medium.windows_non_readonly"] });
    expect(classifyCommandRisk(`${CONNECTION_WATCH.slice(0, -1)}; Get-Content C:\\certs\\server.key"`, "WINDOWS").sensitivePath).toBe(true);
  });

  it.each([
    "$h.GetEnumerator() | ForEach-Object { $_.Key }", "$h.GetEnumerator() | % { $PSItem.Key }", "foreach ($entry in $h.GetEnumerator()) { $entry.Key }", "$e.Current.Key",
    "(Get-Item C:\\app\\app.exe).Key", "$h.Keys", "$cert.Pem", "$_.ENV", "$x.Rdp", "$x.Pfx", "$x.Keystore", "$x.P12", "$x.Env.Name", "$h[$_.Key]", "$_.Key, $_.Value",
    "Write-Output ($x.Key)", "$x.ToString().Pem", "Get-Content $f.key", "@{ a = 1 }.GetEnumerator() | % { $_.Key }",
  ])("takes %j for the member of a value, not for a file", (program) => {
    expect(classifyCommandRisk(powershell(program), "WINDOWS").sensitivePath).toBe(false);
    expect(classifyCommandRisk(windowsPowerShellCommand(program), "WINDOWS").sensitivePath).toBe(false);
  });

  it.each([
    "(Get-Content C:\\certs\\server.key)[0]", "$k=(Get-Content C:\\certs\\server.key)[0..5]; $k", "(Get-Content C:\\certs\\server.key).Length", "foreach ($line in (Get-Content C:\\certs\\server.key)) { $line }",
    // A file by the name of a variable: its value is what the file holds.
    "${C:\\certs\\server.key}", "${C:\\certs\\server.key}[0]", "$x=${c:/certs/server.key}; $x",
  ])("sees the key that %j reads", (program) => {
    expect(classifyCommandRisk(powershell(program), "WINDOWS").sensitivePath).toBe(true);
    expect(classifyCommandRisk(windowsPowerShellCommand(program), "WINDOWS").sensitivePath).toBe(true);
  });

  it("sees a key in a string that PowerShell fills in", () => {
    expect(classifyCommandRisk(windowsPowerShellCommand('"the key: ${C:\\certs\\server.key}"'), "WINDOWS").sensitivePath).toBe(true);
  });
});
