import { describe, expect, it } from "vitest";

import { classifyCommandRisk } from "../risk-classifier";

const level = (command: string) => classifyCommandRisk(command, "WINDOWS").level;
const program = (text: string) => `powershell -NoProfile -Command "${text}"`;

/** The hub asks people and agents to write PowerShell for a Windows server as powershell -NoProfile -Command "…". */
describe("read-only programs on a Windows server", () => {
  it.each([
    program("Get-Date"),
    program("Get-Service Spooler"),
    program("Get-Service | Where-Object Status -eq Running | Sort-Object DisplayName | Format-Table Name,Status -AutoSize"),
    program("Get-Process | Sort-Object CPU -Descending | Select-Object -First 10 Name,Id,CPU,WorkingSet64"),
    program("Get-CimInstance Win32_Service -Filter 'Name=''Spooler''' | Format-List *"),
    program("Get-ScheduledTask -TaskName VControlHubAgent | Get-ScheduledTaskInfo"),
    program("Get-Content C:\\inetpub\\logs\\app.log -Tail 50 | Select-String 'a|b; c'"),
    program("Get-Date; Get-Volume | ConvertTo-Json -Depth 3;"),
    program("Get-Service '打印服务'"),
    'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-HotFix"',
    'pwsh -NoLogo -c "Get-NetTCPConnection -State Listen"',
    "netstat -ano",
    "netstat -a -n -p TCP",
    "sc query Spooler",
    'sc.exe qc "Windows Update"',
    "schtasks /query /fo LIST /v",
    'schtasks /query /tn "\\Microsoft\\Windows\\Defrag\\ScheduledDefrag" /fo csv',
  ])("rates %s as a read", (command) => {
    expect(classifyCommandRisk(command, "WINDOWS")).toMatchObject({ level: "low", reasons: ["low.windows_readonly"], denylisted: false });
  });

  it.each([
    // Something other than a read, in any stage or statement.
    program("Restart-Service Spooler"),
    program("Get-Service Spooler | Restart-Service"),
    program("Get-Process notepad | ForEach-Object Kill"),
    program("Get-Date; Stop-Service Spooler"),
    program("Get-Content C:\\a.txt | Out-File C:\\b.txt"),
    program("Get-Content C:\\a.txt | Set-Content C:\\b.txt"),
    program("Get-Date || Stop-Service Spooler"),
    program("Get-Date | "),
    program("| Get-Date"),
    program(""),
    // Code, variables, redirection, escapes and comments.
    program("Get-Process | Where-Object { Stop-Computer }"),
    program("Get-Date (Remove-Item C:\\data)"),
    program("Get-Date $(Remove-Item C:\\data)"),
    program("Get-Service & calc"),
    program("Get-Service > C:\\out.txt"),
    program("Get-Service `\nStop-Service Spooler"),
    program("Get-Service\nStop-Service Spooler"),
    program("Get-Service %COMSPEC%"),
    program("Get-Service # comment"),
    program("Get-Date [System.IO.File]::ReadAllText('C:\\secret')"),
    program("Get-Service 'unclosed | Stop-Service Spooler"),
    program("Get-Service ’x’"),
    // The quotes end early, so cmd.exe or PowerShell reads the rest differently.
    'powershell -NoProfile -Command "Get-Service" & calc',
    'powershell -NoProfile -Command "Get-Service" "| Stop-Service"',
    'powershell -NoProfile -Command Get-Service | Stop-Service',
    'powershell -NoProfile -Command "Get-Service" ; Stop-Service Spooler',
    'powershell -NoProfile -File "C:\\script.ps1"',
    'powershell -NoProfile -WorkingDirectory C:\\ -Command "Get-Date"',
    // Another computer, a wait without end, and stores of secrets that are no files.
    program("Get-Service -ComputerName srv2"),
    program("Get-CimInstance Win32_Service -CimSession srv2"),
    program("Get-Content C:\\logs\\app.log -Wait"),
    program("Get-Content \\\\srv2\\share\\a.txt"),
    program("Get-ChildItem Env:"),
    program("Get-ChildItem 'HKLM:\\SOFTWARE\\Microsoft'"),
    program("Get-ChildItem C:\\,Cert:\\LocalMachine"),
    "Get-ChildItem HKLM:\\SOFTWARE",
    "powershell -NoProfile -Command Get-ChildItem Env:",
    // cmd.exe tools beyond a read; in PowerShell `sc` is Set-Content.
    "netstat -ano 5",
    "sc stop Spooler",
    "sc \\\\srv2 query",
    "sc query Spooler & sc stop Spooler",
    "powershell -NoProfile -Command sc query Spooler",
    program("sc query Spooler"),
    "schtasks /run /tn Backup",
    "schtasks /query /s srv2",
    "schtasks /query /xml",
  ])("does not rate %s as a read", (command) => {
    expect(["high", "critical"]).toContain(level(command));
  });

  it("still reports a protected file and a denylisted action inside a program", () => {
    expect(classifyCommandRisk(program("Get-Content C:\\Windows\\System32\\config\\SAM"), "WINDOWS")).toMatchObject({ level: "high", sensitivePath: true });
    expect(classifyCommandRisk(program("Stop-Computer -Force"), "WINDOWS").denylisted).toBe(true);
  });
});
