import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { isBlockedIpAddress } from "@/lib/security/ip-blocklist";
import { S3Client } from "@/lib/storage/offsite/s3-client";
import { sanitizeMagnetLink } from "@/lib/downloads/source-url";
import { SETTING_VALUE_SCHEMAS } from "@/lib/settings/schema";
import { itsmCredentialsSchema } from "@/lib/itsm/schema";
import { sendTelegramMessage } from "@/lib/notification/telegram";
import { deliverOutbound } from "@/lib/itsm/adapters";
import {
	getPending2faCookieName,
	getPending2faCookieNameForWrite,
	getSessionCookieName,
	getSessionCookieNameForWrite,
	getSessionSigningSecret,
} from "@/lib/auth/session";
import { getCsrfCookieName, getCsrfCookieNameForWrite } from "@/lib/auth/csrf";
import { requestPassesCsrfCheck } from "@/lib/auth/csrf-request";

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

describe("P1-3: S3 client loopback SSRF hardening", () => {
	it("separates allowPrivate from allowLoopback in isBlockedIpAddress", () => {
		// Private LAN (RFC 1918) allowed when allowPrivate: true, allowLoopback: false
		expect(isBlockedIpAddress("10.0.0.5", { allowPrivate: true, allowLoopback: false })).toBe(false);
		expect(isBlockedIpAddress("192.168.1.20", { allowPrivate: true, allowLoopback: false })).toBe(false);
		// All loopback encodings must stay blocked when allowLoopback: false
		for (const loopback of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::7f00:1", "0.0.0.0"]) {
			expect(isBlockedIpAddress(loopback, { allowPrivate: true, allowLoopback: false }), loopback).toBe(true);
		}
		// Link-local & EC2 metadata always blocked
		expect(isBlockedIpAddress("169.254.169.254", { allowPrivate: true, allowLoopback: true })).toBe(true);
		expect(isBlockedIpAddress("fd00:ec2::254", { allowPrivate: true, allowLoopback: true })).toBe(true);
	});

	it("rejects IPv6-mapped/compatible loopback S3 endpoints", () => {
		for (const endpoint of [
			"http://[::ffff:7f00:1]:9000",
			"http://[::7f00:1]:9000",
			"http://127.0.0.2:9000",
			"http://[::1]:9000",
			"http://169.254.169.254:9000",
		]) {
			expect(
				() =>
					new S3Client({
						endpoint,
						region: "us-east-1",
						bucket: "backups",
						accessKeyId: "AKIA_TEST",
						secretAccessKey: "SECRET_TEST",
					}),
				endpoint,
			).toThrow(/loopback|metadata/i);
		}
	});
});

describe("P2-1: deploy.sh privilege boundary", () => {
	it("locks down promoted artifacts, drops privileges for the gateway probe, and verifies smoke-test ownership", async () => {
		const script = await readFile(path.resolve("deploy.sh"), "utf8");
		expect(script).toContain('chown -R root:root "$APP_DIR/dist" "$APP_DIR/node_modules"');
		expect(script).toContain('runuser -u "$APP_USER"');
		expect(script).toContain('smoke_script="$APP_DIR/deploy/smoke-test.sh"');
		expect(script).not.toContain('bash "$stage_dir/deploy/smoke-test.sh"');
	});
});

describe("P2-4: AUTH_SESSION_SECRET production minimum strength", () => {
	it("rejects short or placeholder secrets in production and accepts strong 32+ byte secrets", () => {
		vi.stubEnv("NODE_ENV", "production");

		vi.stubEnv("AUTH_SESSION_SECRET", "short-secret");
		expect(() => getSessionSigningSecret()).toThrow(/at least 32 bytes/i);

		vi.stubEnv("AUTH_SESSION_SECRET", "REPLACE_WITH_A_VERY_LONG_PLACEHOLDER_SECRET_VALUE");
		expect(() => getSessionSigningSecret()).toThrow(/placeholder/i);

		vi.stubEnv("AUTH_SESSION_SECRET", "dev-only-session-secret-change-me-1234567890");
		expect(() => getSessionSigningSecret()).toThrow(/placeholder/i);

		const strong = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4";
		vi.stubEnv("AUTH_SESSION_SECRET", strong);
		expect(getSessionSigningSecret()).toBe(strong);
	});
});

describe("P2-6: __Host- cookie prefix on HTTPS", () => {
	it("applies __Host- prefix on production HTTPS writes and keeps base names on HTTP", () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("APP_SLUG", "vcontrolhub");
		vi.stubEnv("AUTH_SESSION_COOKIE_NAME", "");

		expect(getSessionCookieName()).toBe("vcontrolhub_session");
		expect(getSessionCookieNameForWrite(true)).toBe("__Host-vcontrolhub_session");
		expect(getSessionCookieNameForWrite(false)).toBe("vcontrolhub_session");

		expect(getPending2faCookieName()).toBe("vcontrolhub_pending_2fa");
		expect(getPending2faCookieNameForWrite(true)).toBe("__Host-vcontrolhub_pending_2fa");
		expect(getPending2faCookieNameForWrite(false)).toBe("vcontrolhub_pending_2fa");

		expect(getCsrfCookieName()).toBe("csrf_token");
		expect(getCsrfCookieNameForWrite(true)).toBe("__Host-csrf_token");
		expect(getCsrfCookieNameForWrite(false)).toBe("csrf_token");
	});

	it("prioritizes __Host-csrf_token over a subdomain-tossed legacy csrf_token", () => {
		const matchingHost = new Request("https://hub.example.test/api/test", {
			method: "POST",
			headers: {
				cookie: "csrf_token=evil-tossed; __Host-csrf_token=real-secret",
				"x-csrf-token": "real-secret",
			},
		});
		expect(requestPassesCsrfCheck(matchingHost)).toBe(true);

		const tossedAttack = new Request("https://hub.example.test/api/test", {
			method: "POST",
			headers: {
				cookie: "csrf_token=evil-tossed; __Host-csrf_token=real-secret",
				"x-csrf-token": "evil-tossed",
			},
		});
		expect(requestPassesCsrfCheck(tossedAttack)).toBe(false);
	});
});

describe("P2-7: magnet link sanitizer strips web-seeds and case-variant trackers", () => {
	it("strips ws, xs, as, unknown params, and uppercase/indexed private trackers while keeping xt/dn/xl/public tr", () => {
		const raw = [
			"magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
			"dn=Ubuntu+ISO",
			"xl=1024",
			"ws=http%3A%2F%2F127.0.0.1%3A8080%2Fsecret",
			"xs=http%3A%2F%2F169.254.169.254%2Flatest",
			"as=http%3A%2F%2F10.0.0.1%2Ffile",
			"TR=http%3A%2F%2F127.0.0.1%3A6969%2Fannounce",
			"tr.1=http%3A%2F%2F192.168.1.1%2Fannounce",
			"tr=https%3A%2F%2Ftracker.opentrackr.org%3A443%2Fannounce",
		].join("&");

		const sanitized = sanitizeMagnetLink(raw);
		expect(sanitized.url).toBe(
			"magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Ubuntu+ISO&xl=1024&tr=https%3A%2F%2Ftracker.opentrackr.org%3A443%2Fannounce",
		);
		expect(sanitized.droppedTrackers).toBe(5);
	});
});

describe("P2-8: Telegram botToken validation prevents URL path/query injection", () => {
	it("rejects slash/query/fragment characters in settings & ITSM schemas", () => {
		const settingSchema = SETTING_VALUE_SCHEMAS["telegram.botToken"]!;
		expect(settingSchema.safeParse("123456:AAH_valid-Token_09").success).toBe(true);
		expect(settingSchema.safeParse("").success).toBe(true);
		for (const bad of ["123:abc/../../getMe?x=1", "123:abc#frag", "123:abc?foo=bar", "123:abc def"]) {
			expect(settingSchema.safeParse(bad).success, bad).toBe(false);
			expect(itsmCredentialsSchema.safeParse({ botToken: bad }).success, bad).toBe(false);
		}
	});

	it("refuses malicious botToken before making any network call in notification & ITSM adapters", async () => {
		const fetcher = vi.fn();
		await expect(
			sendTelegramMessage("12345", "hello", { botToken: "123:abc/../getUpdates?x=1" }, fetcher as unknown as typeof fetch),
		).rejects.toThrow(/Invalid Telegram bot token/i);
		expect(fetcher).not.toHaveBeenCalled();

		const globalFetchSpy = vi.spyOn(globalThis, "fetch");
		const itsmResult = await deliverOutbound({
			provider: "telegram",
			config: { chatId: "12345" },
			credentials: { botToken: "123:abc/../getUpdates?x=1" },
			payload: {
				eventType: "alert",
				ticketId: "tkt_12345678",
				title: "Test",
				description: "Body",
				status: "OPEN",
				priority: "HIGH",
			},
		});
		expect(itsmResult.ok).toBe(false);
		expect(itsmResult.error).toMatch(/invalid/i);
		expect(fetcher).not.toHaveBeenCalled();
		expect(globalFetchSpy).not.toHaveBeenCalled();
	});
});
