import { describe, expect, it } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import {
	commandMentionsSensitivePath,
	isSensitiveRemotePath,
} from "@/lib/command/sensitive-paths";

describe("Joint Audit R1 fixes (Opus 5.5 high + Gemini)", () => {
	describe("R1-P1-2 & R1-P2-D: Command risk classifier quoting/escape/glob/Unicode-dash hardening", () => {
		it("blocks quoted or escaped destructive flags and binaries", () => {
			const dangerousLinux = [
				"find /srv/www -de''lete",
				"find /srv/www -dele\\te",
				"find /tmp -ex''ec touch /tmp/x {} +",
				"rg --p''re=rm -l x /srv",
				"sort '-o' /srv/app/config.yml /dev/null",
				"r''m -rf /srv/app",
				"\\rm -rf /srv/app",
			];
			for (const cmd of dangerousLinux) {
				const res = classifyCommandRisk(cmd, "LINUX");
				expect(["high", "critical"], `unexpected level for ${cmd}: ${res.level}`).toContain(res.level);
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

		it("blocks Windows PowerShell Unicode en-dash/em-dash parameter bypasses", () => {
			for (const dash of ["\u2013", "\u2014", "\u2015"]) {
				const cmd = `Get-WmiObject Win32_Process ${dash}ComputerName dc01`;
				const res = classifyCommandRisk(cmd, "WINDOWS");
				expect(["high", "critical"], `unexpected level for dash U+${dash.codePointAt(0)?.toString(16)}: ${res.level}`).toContain(res.level);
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
