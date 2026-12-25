import { describe, expect, it } from "vitest";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";

describe("PowerShell parameters written short", () => {
  it("does not rate an abbreviated -Wait/-ComputerName, a forward-slash network path or :: as a read", () => {
    for (const dangerous of [
      "Get-Content C:\\logs\\app.log -w",
      "Get-Content C:\\logs\\app.log -wa",
      "Get-Process -cn remote-host",
      "Get-Service -c remote-host",
      "Get-Service -Comp remote-host",
      "Get-Service -ServerName remote-host",
      "Get-Content //attacker/share/secret.txt",
      "Get-Content \"//attacker/share/secret.txt\"",
      "Get-Date [System.IO.File]::ReadAllText('C:\\secret')",
    ]) {
      expect(classifyCommandRisk(dangerous, "WINDOWS").level, dangerous).not.toBe("low");
    }
    expect(classifyCommandRisk("powershell -NoProfile -c Get-Process", "WINDOWS").level).toBe("low");
    expect(classifyCommandRisk("Get-Service", "WINDOWS").level).toBe("low");
  });
});
