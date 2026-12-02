// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { optionalRestoreUnitStopped, resolveRestoreAppUser } from "../../../scripts/lib/backup-common.mjs";

const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "/bin/bash";
const roots: string[] = [];
const script = (name: string) => readFileSync(name, "utf8").replaceAll("\r\n", "\n");
function fixture() {
	const dir = mkdtempSync(path.join(tmpdir(), "vch-r4-"));
	roots.push(dir);
	return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("restore service identity", () => {
	it.each([
		["operator", "unit-user", "runtime", "local", "operator"],
		["", "unit-user", "runtime", "local", "unit-user"],
		["", "", "runtime", "local", "runtime"],
		["", "", "", "local", "local"],
		["", "", "", "", "vcontrolhub"],
	] as const)("resolves explicit=%s unit=%s runtime=%s local=%s before validating %s", async (explicit, unit, runtime, local, expected) => {
		const run = vi.fn(async (cmd: string) => ({ stdout: cmd === "id" ? "1020\n" : unit, stderr: "", code: 0 }));
		const user = await resolveRestoreAppUser({ explicit, runtime: { APP_USER: runtime, APP_SLUG: "root" }, env: { APP_USER: local, APP_SLUG: "root" }, prefix: "tenant", systemd: true, uid: 0 }, run);
		expect(user).toBe(expected);
		if (!explicit) expect(run).toHaveBeenCalledWith("systemctl", ["show", "-p", "User", "--value", "tenant-next.service"]);
		expect(run).toHaveBeenCalledTimes(explicit ? 1 : 2);
		expect(run).toHaveBeenLastCalledWith("id", ["-u", "--", expected]);
	});
	it("rejects an unconfirmed account or a root alias without consulting systemd on a non-systemd install", async () => {
		for (const stdout of ["0", ""]) {
			const run = vi.fn(async () => ({ stdout, stderr: "", code: 0 }));
			await expect(resolveRestoreAppUser({ explicit: "", runtime: {}, env: { APP_SLUG: "root" }, prefix: "brand", systemd: false, uid: 0 }, run)).rejects.toThrow("APP_USER=vcontrolhub");
			expect(run).toHaveBeenCalledTimes(1);
		}
	});
});

describe("optional backup unit preflight", () => {
	it.each([
		["not-found", "", true], ["loaded", "active", false], ["masked", "active", false], ["masked", "", false],
		["masked", "inactive", true], ["masked", "failed", true], ["error", "deactivating", false],
	] as const)("checks LoadState=%s and ActiveState=%s", (load, active, stopped) => {
		expect(optionalRestoreUnitStopped({ ok: true, load, active })).toBe(stopped);
		expect(optionalRestoreUnitStopped({ ok: false, load, active })).toBe(false);
	});
});

describe("deploy configuration repair", () => {
	const direct = "\treverse_proxy /direct 127.0.0.1:31888\n";
	const subtree = direct.replace("/direct ", "/direct/* ");
	const site = (name: string, routes: string, upstream: string) => `${name} {\n${routes}\treverse_proxy ${upstream}\n}\n`;
	function repair(caddy: string, upstream: string) {
		const dir = fixture();
		writeFileSync(path.join(dir, "Caddyfile"), caddy);
		return spawnSync(bash, ["-s", "--", upstream], { cwd: dir, input: script("deploy/lib/caddy-grace-period.sh") + '\ncaddyfile_with_direct Caddyfile "$1"\n', encoding: "utf8" });
	}
	it.each(["", direct, subtree, direct + subtree])("adds just the target site's missing matchers (%j)", routes => {
		const unrelated = site("other.test", direct + subtree, "127.0.0.1:3000");
		const result = repair(unrelated + site("target.test", routes, "localhost:4210"), "[::1]:4210");
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(unrelated + site("target.test", routes === subtree ? subtree + direct : direct + subtree, "localhost:4210"));
	});
	it("accepts the fully routed installer snippet unchanged and refuses ambiguous or unrelated sites", () => {
		const template = script("deploy/Caddyfile.example");
		expect(repair(template, "127.0.0.1:3000").stdout).toBe(template);
		const local = site("one.test", "", "localhost:4210");
		for (const result of [repair(local, "192.0.2.5:4210"), repair(local, "127.other.test:4210"), repair(local + site("two.test", "", "127.0.0.1:4210"), "127.0.0.1:4210")]) {
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
		}
	});
	it.each(["0", "false", "absent", "duplicate"])("fixes stale aria2 setting %s once and rolls back the exact file", previous => {
		const deploy = script("deploy.sh");
		const edit = deploy.match(/\tfor env_file in "\$runtime_env_file"[^]*?\n\tdone\n/)![0];
		const rollback = deploy.match(/for index in "\$\{!aria2_env_targets\[@\]\}"[^]*?\n\s*done\n/)![0];
		const dir = fixture();
		const original = "KEEP=other\n" + (previous === "duplicate" ? "ARIA2_MANAGED_EXTERNALLY=1\nexport ARIA2_MANAGED_EXTERNALLY=false" : previous === "absent" ? "" : `ARIA2_MANAGED_EXTERNALLY=${previous}`);
		writeFileSync(path.join(dir, ".env.local"), original);
		const result = spawnSync(bash, ["-s"], { cwd: dir, encoding: "utf8", input: `set -eu\nAPP_DIR=.\nruntime_env_file=./.env.local\nrollback_dir=.\nmkdir units\naria2_env_targets=()\n${edit}\n[ "\${#aria2_env_targets[@]}" = 1 ]\ncat .env.local\n${rollback}` });
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("ARIA2_MANAGED_EXTERNALLY=1");
		expect(result.stdout).not.toMatch(/=false|=0|export /);
		expect(readFileSync(path.join(dir, ".env.local"), "utf8")).toBe(original);
	});
});

describe("installed smoke settings", () => {
	const smoke = script("deploy/smoke-test.sh");
	it.each([["cli", "exported", "cli"], ["", "exported", "exported"], ["", "", "installed"]] as const)("probes the units selected by arg=%s and env=%s", (arg, override, expected) => {
		const dir = fixture();
		mkdirSync(path.join(dir, "lib"));
		writeFileSync(path.join(dir, "lib/listen-address.sh"), script("deploy/lib/listen-address.sh"));
		writeFileSync(path.join(dir, "smoke.sh"), smoke);
		writeFileSync(path.join(dir, ".env.runtime"), "APP_SLUG=brand\nSERVICE_PREFIX=installed\nSSH_WS_SECRET=fixture\nSSH_WS_ALLOWED_ORIGINS=https://example.test\n");
		const result = spawnSync(bash, ["-s", "--", arg], { cwd: dir, encoding: "utf8", input: `
			export APP_DIR=. SERVICE_PREFIX=${override} SMOKE_SCOPE=systemd APP_USER=root
			unset ENV_FILE NEXT_PORT NEXT_HOST SSH_WS_PORT SSH_WS_HOST
			curl() { printf 200; }; env() { return 0; }
			ss() { printf 'LISTEN 0 128 127.0.0.1:%s *:*\\n' 3000 3001; }
			systemctl() { echo "$*" >> unit-log; }
			source ./smoke.sh example.test "$1"` });
		expect(result.status, result.stdout + result.stderr).toBe(0);
		const log = readFileSync(path.join(dir, "unit-log"), "utf8");
		for (const role of ["next", "worker", "ssh-ws"]) expect(log).toContain(`is-active -- ${expected}-${role}`);
		expect(log).not.toContain("brand-");
	});
	it.each([
		["127.255.10.2", true], ["[::1]", true], ["::1", true], ["[::ffff:127.1.2.3]", true],
		["0.0.0.0", false], ["*", false], ["::", false], ["[::]", false], ["192.0.2.1", false], ["[2001:db8::2]", false], ["[::ffff:192.0.2.1]", false],
	] as const)("checks all sockets on the Next port when an additional socket binds %s", (host, safe) => {
		const check = smoke.match(/no_public_listener\(\) \{[^]*?\n\}/)![0];
		const result = spawnSync(bash, ["-s"], { encoding: "utf8", input: `set -o pipefail\nNEXT_PORT=4210\nss() { [ "$*" = '-H -lnt' ] || return 1; printf 'LISTEN 0 128 %s 0.0.0.0:*\\n' '127.0.0.1:4210' '[::]:42101' '${host}:4210'; }\n${check}\nno_public_listener` });
		expect(result.status, result.stderr).toBe(safe ? 0 : 1);
	});
});
