import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";

describe("Deep 4-shard Opus high audit remediation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("S1-P2-4: Windows risk classifier blocks abbreviated -Wait/-ComputerName, forward-slash UNC, and :: while keeping safe pwsh -c read-only", () => {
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
			expect(["high", "critical"], dangerous).toContain(classifyCommandRisk(dangerous, "WINDOWS").level);
		}
		expect(classifyCommandRisk("powershell -NoProfile -c Get-Process", "WINDOWS").level).toBe("low");
		expect(classifyCommandRisk("Get-Service", "WINDOWS").level).toBe("low");
	});
});
