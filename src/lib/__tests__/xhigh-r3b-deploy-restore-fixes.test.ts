// @vitest-environment node
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseEnvFile, restoreNodeInvocation } from "../../../scripts/lib/backup-common.mjs";
import { resolveLocalTarBinary } from "../runtime/tar-binary";

const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "/bin/bash";
const roots: string[] = [];
function fixture() {
	const dir = mkdtempSync(path.join(tmpdir(), "vch-r3b-"));
	roots.push(dir);
	return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function copyScript(source: string, target: string) {
	mkdirSync(path.dirname(target), { recursive: true });
	writeFileSync(target, readFileSync(source, "utf8").replaceAll("\r\n", "\n"));
}

describe("Round 3B restore privilege boundary", () => {
	it("inspects and extracts a real archive using only the shipped restore scripts and Node built-ins", () => {
		const dir = fixture();
		cpSync("scripts/lib", path.join(dir, "lib"), { recursive: true });
		cpSync("scripts/restore.mjs", path.join(dir, "restore.mjs"));
		writeFileSync(path.join(dir, ".env.local"), "ENCRYPTION_KEY='target#key'\n");
		const tar = spawnSync(resolveLocalTarBinary(), ["-czf", "archive.tar.gz", ".env.local"], { cwd: dir });
		expect(tar.status).toBe(0);
		mkdirSync(path.join(dir, "output"));
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
			import {inspectArchive, extractRestoreFiles} from './lib/backup-common.mjs';
			await extractRestoreFiles('archive.tar.gz', 'output', await inspectArchive('archive.tar.gz'));
			await import('./restore.mjs');
		`], { cwd: dir, encoding: "utf8" });
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toBe("");
		expect(readFileSync(path.join(dir, "output/.env.local"), "utf8")).toBe("ENCRYPTION_KEY='target#key'\n");
		const cli = spawnSync(process.execPath, ["restore.mjs"], { cwd: dir, encoding: "utf8" });
		expect(cli.status, cli.stderr).toBe(1);
		expect(cli.stderr).toContain("Usage: node scripts/restore.mjs");
		expect(parseEnvFile('export ENCRYPTION_KEY="first\nsecond" # comment\n').ENCRYPTION_KEY).toBe("first\nsecond");
		expect(parseEnvFile('ENCRYPTION_KEY="first\\"second"').ENCRYPTION_KEY).toBe('first\\"second');
	});

	it.each([[0, "svc-example", true], [0, "root", false], [1001, "svc-example", false], [undefined, "svc-example", false]] as const)("selects the correct Node child for UID %s and APP_USER %s", (uid, user, drop) => {
		for (const args of [["node_modules/prisma/build/index.js", "migrate", "deploy"], ["dist/seed.js"]]) {
			expect(restoreNodeInvocation(args, user, uid)).toEqual(drop
				? ["/usr/sbin/runuser", ["-u", user, "--", process.execPath, ...args]] : [process.execPath, args]);
		}
	});

	it.each(["gnu", "pax"])("reads long %s member names produced by the platform tar", async (format) => {
		const { inspectArchive, extractRestoreFiles } = await import("../../../scripts/lib/backup-common.mjs");
		const dir = fixture();
		const archive = path.join(dir, "long.tar.gz");
		const name = "storage/" + "a".repeat(110);
		mkdirSync(path.join(dir, "storage"));
		writeFileSync(path.join(dir, name), "fixture bytes");
		const tar = resolveLocalTarBinary();
		const bsd = spawnSync(tar, ["--version"], { encoding: "utf8" }).stdout?.includes("bsdtar");
		const created = spawnSync(tar, [`--format=${bsd && format === "gnu" ? "gnutar" : format}`, "-czf", "long.tar.gz", name], { cwd: dir, encoding: "utf8" });
		expect(created.status, created.stderr).toBe(0);
		const plan = await inspectArchive(archive);
		expect(plan.files.has(name)).toBe(true);
		await extractRestoreFiles(archive, path.join(dir, "out"), plan);
		expect(readFileSync(path.join(dir, "out", name), "utf8")).toBe("fixture bytes");
	});
});

describe.skipIf(!existsSync(bash))("Round 3B deploy probes", () => {
	it.each([
		["2001:db8::10", "[2001:db8::10]", "[2001:db8::10]", true],
		["::", "[::]", "[::1]", true],
		["0.0.0.0", "0.0.0.0", "127.0.0.1", true],
		["::1", "[::1]", "[::1]", false],
	] as const)("probes configured %s and separately detects public listeners", (host, bound, client, exposed) => {
		const dir = fixture();
		copyScript("deploy/smoke-test.sh", path.join(dir, "smoke-test.sh"));
		copyScript("deploy/lib/listen-address.sh", path.join(dir, "lib/listen-address.sh"));
		mkdirSync(path.join(dir, "scripts"));
		writeFileSync(path.join(dir, "scripts/check-ssh-gateway.mjs"), "");
		writeFileSync(path.join(dir, ".env.runtime"), "SSH_WS_SECRET=fixture\nSSH_WS_ALLOWED_ORIGINS=https://example.test\nNEXT_PORT=4800\n");
		writeFileSync(path.join(dir, ".env.local"), `NEXT_HOST='${host}'\nNEXT_PORT=9999\nSSH_WS_HOST=127.0.0.42\nSSH_WS_PORT=4801\n`);
		const result = spawnSync(bash, ["-c", `
			systemctl() { return 0; }; curl() { echo "\${!#}" >> urls; printf 200; }
			ss() { printf '%s\\n' 'LISTEN 0 128 ${bound}:4800 0.0.0.0:*' 'LISTEN 0 128 127.0.0.42:4801 0.0.0.0:*'; }
			export APP_DIR="$PWD" ENV_FILE="$PWD/.env.runtime" APP_USER=root SMOKE_SCOPE=systemd
			unset NEXT_HOST SSH_WS_HOST SSH_WS_PORT NEXT_PORT
			source ./smoke-test.sh example.test
		`], { cwd: dir, encoding: "utf8" });
		expect(result.status, result.stdout + result.stderr).toBe(exposed ? 1 : 0);
		expect(result.stdout).toContain(`${exposed ? "❌" : "✅"} No direct public Next.js access`);
		expect(result.stdout).toContain("✅ SSH-WS on 127.0.0.42:4801");
		expect(readFileSync(path.join(dir, "urls"), "utf8").trim().split(/\r?\n/)).toEqual(Array(2).fill(`http://${client}:4800/login`));
	});

	it.each([
		["reverse_proxy 127.0.0.1:3000\nreverse_proxy [::1]:4210", "[::1]:4210"],
		["reverse_proxy localhost:4210", "localhost:4210"],
		["reverse_proxy 127.0.0.1:3000", null],
		["# reverse_proxy [::1]:4210\nreverse_proxy [::1]:42101", null],
		["reverse_proxy [::1]:4210\nreverse_proxy [::1]:4210", null],
	] as const)("injects /direct only before an unambiguous Next upstream: %s", (caddy, expected) => {
		const dir = fixture();
		copyScript("deploy/lib/caddy-grace-period.sh", path.join(dir, "caddy.sh"));
		copyScript("deploy/lib/listen-address.sh", path.join(dir, "listen.sh"));
		writeFileSync(path.join(dir, ".env.runtime"), "NEXT_HOST=::1\n");
		writeFileSync(path.join(dir, ".env.local"), "NEXT_PORT=4210\n");
		writeFileSync(path.join(dir, "Caddyfile"), `example.test {\n\t${caddy.replaceAll("\n", "\n\t")}\n}\n`);
		const result = spawnSync(bash, ["-c", 'unset NEXT_HOST NEXT_PORT; source ./listen.sh; source ./caddy.sh; caddyfile_with_direct Caddyfile "$(next_upstream . .env.runtime)"'], { cwd: dir, encoding: "utf8" });
		expect(result.status, result.stderr).toBe(expected ? 0 : 1);
		if (expected) expect(result.stdout).toContain(`reverse_proxy /direct 127.0.0.1:31888\n\treverse_proxy /direct/* 127.0.0.1:31888\n\treverse_proxy ${expected}\n`);
		else expect(result.stdout).not.toContain("reverse_proxy /direct");
	});
});
