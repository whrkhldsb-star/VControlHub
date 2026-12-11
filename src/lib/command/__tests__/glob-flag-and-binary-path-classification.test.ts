import { describe, expect, it } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";

describe("Joint Audit R2 fixes (Opus 5.5 high + Gemini)", () => {
	describe("R2-P2-3 & R3-P2-3: Glob-in-flag, leading-glob, and non-system binary path hardening", () => {
		it("elevates unquoted globs that can expand to flags and non-system binary paths to high risk", () => {
			const bypasses = [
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
				'/tmp/cat -c "r\\m -rf /srv"',
				"./ls -la /srv/app",
				"/home/user/bin/tail -n 10 /var/log/app.log",
			];
			for (const cmd of bypasses) {
				const res = classifyCommandRisk(cmd, "LINUX");
				expect(["high", "critical"], `expected high/critical for: ${cmd}`).toContain(res.level);
			}
			// Normal non-interactive sudo with literal username stays medium (low + sudo elevation)
			expect(classifyCommandRisk("sudo -n -u postgres ls /var/log", "LINUX").level).toBe("medium");
		});

		it("keeps bare and standard system-dir read-only binaries at low risk", () => {
			const safe = [
				"/usr/bin/ls -la /srv/app",
				"/bin/cat /var/log/app.log",
				'find /var/log -name "*.log"',
				"tail -n 50 /var/log/nginx/*.log",
			];
			for (const cmd of safe) {
				const res = classifyCommandRisk(cmd, "LINUX");
				expect(res.level, `expected low risk for: ${cmd}`).toBe("low");
			}
		});
	});
});
