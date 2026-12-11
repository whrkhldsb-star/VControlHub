import { afterEach, describe, expect, it, vi } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("P1-1: command risk classifier bypass hardening", () => {
	it("classifies code-execution and file-write flags on find, sort, git, tar, zip, certbot, redis-cli, and mysqladmin as high+", () => {
		const highCommands = [
			"find /tmp -fprintf /etc/cron.d/pwn '* * * * * root id\\n'",
			"find /tmp -fprint0 /tmp/out",
			"sort -o /etc/crontab /tmp/in",
			"sort --output=/etc/crontab /tmp/in",
			"sort --compress-program=sh /tmp/in",
			"git -c core.sshCommand='sh -c id' status",
			"git --exec-path=/tmp status",
			"git branch -D main",
			"git push --force origin main",
			"date -s '2020-01-01'",
			"hostname evil-host",
			"ip route del default",
			"ip link set eth0 down",
			"ifconfig eth0 down",
			"route del default",
			"dmesg -C",
			"journalctl --vacuum-size=1M",
			"tar --to-command=sh -xf archive.tar",
			"tar --checkpoint-action=exec=sh -xf archive.tar",
			"zip -TT 'sh -c id' out.zip file.txt",
			"certbot renew --deploy-hook 'id'",
			"redis-cli flushall",
			"mysqladmin drop app",
		];
		for (const cmd of highCommands) {
			const res = classifyCommandRisk(cmd, "LINUX");
			expect(["high", "critical"], `expected high+ for: ${cmd}`).toContain(res.level);
		}
	});

	it("marks destructive commands wrapped in git alias (!rm -rf /) as critical + denylisted", () => {
		const res = classifyCommandRisk("git -c alias.x='!rm -rf --no-preserve-root /' x", "LINUX");
		expect(res.level).toBe("critical");
		expect(res.denylisted).toBe(true);
	});

	it("keeps benign read-only invocations of date, sort, ip, hostname, git, dmesg, journalctl low", () => {
		for (const cmd of [
			"date -u",
			"hostname -f",
			"sort -u /var/log/syslog",
			"ip -br addr show",
			"ip route show",
			"ifconfig eth0",
			"route -n",
			"dmesg -T",
			"journalctl -u nginx -n 50 --no-pager",
			"git status",
			"git log -n 5",
		]) {
			const res = classifyCommandRisk(cmd, "LINUX");
			expect(res.level, `expected low for: ${cmd}`).toBe("low");
		}
	});

	it("blocks Windows PowerShell subexpressions and dangerous cmdlets from safe read-only classification", () => {
		for (const bypass of [
			'powershell -NoProfile -Command Get-Date (Invoke-Expression "whoami")',
			"Get-Date (Remove-Item C:\\temp\\test.txt)",
			"Get-Service @splat",
			"Get-Process { Stop-Process -Id 1 }",
			"Get-Date $env:TEMP",
		]) {
			const res = classifyCommandRisk(bypass, "WINDOWS");
			expect(["high", "critical"], `expected high+ for Windows bypass: ${bypass}`).toContain(res.level);
		}
		expect(classifyCommandRisk("Get-Service nginx", "WINDOWS").level).toBe("low");
	});
});
