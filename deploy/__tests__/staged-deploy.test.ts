// @vitest-environment node
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const describeLinux = process.platform === "linux" ? describe : describe.skip;

async function fixture(mode: "build-fail" | "probe-fail" | "invalid-artifact" | "good", rootDir?: string, instance = "app") {
	const root = await mkdtemp(path.join(tmpdir(), "vch-staged-deploy-"));
	roots.push(root);
	const app = path.join(rootDir ?? root, instance);
	const bin = path.join(root, "bin");
	const units = path.join(root, "units");
	for (const dir of [app, bin, units, path.join(app, "scripts"), path.join(app, "deploy")]) await mkdir(dir, { recursive: true });
	for (const artifact of [".next", "dist", "node_modules"]) {
		await mkdir(path.join(app, artifact));
		await writeFile(path.join(app, artifact, "version"), "previous");
	}
	await writeFile(path.join(app, "scripts/check-ssh-gateway.mjs"), "// fixture gateway helper\n");
	await writeFile(path.join(app, ".env.runtime"), "SSH_WS_ALLOWED_ORIGINS=https://fixture.example.test\n", { mode: 0o600 });
	await mkdir(path.join(app, "storage"), { mode: 0o700 });
	await writeFile(path.join(app, "storage/private-data"), "existing data", { mode: 0o600 });
	await writeFile(path.join(app, "deploy/smoke-test.sh"), "#!/bin/bash\nexit 0\n");
	await writeFile(path.join(units, "fixture-next.service"), "Description=previous\nExecStart=/opt/fixture/dist/server.js\n");
	await writeFile(path.join(units, "fixture-worker.service"), "Description=custom-worker-preserved\n");
	const log = path.join(root, "commands.log");
	await writeFile(path.join(bin, "systemctl"), '#!/bin/bash\nprintf "systemctl %s\\n" "$*" >> "$DEPLOY_TEST_LOG"\ncase "$*" in *vcontrolhub-direct*) exit 1;; "is-active --quiet fixture-aria2") [ "$WAS_ACTIVE" = 1 ]; exit;; "is-enabled --quiet fixture-aria2") [ "$WAS_ENABLED" = 1 ]; exit;; esac\nexit 0\n', { mode: 0o755 });
	await writeFile(path.join(bin, "sudo"), `#!/bin/bash
printf 'build %s\\n' "$*" >> "$DEPLOY_TEST_LOG"
if [ "$3" = tar ]; then shift 2; exec "$@"; fi
if [[ "$*" == *'npm run build'* && "$*" != *'build:runtime'* ]]; then
  [ "$DEPLOY_TEST_MODE" != 'build-fail' ] || exit 41
  mkdir -p .next
  printf candidate > .next/BUILD_ID
fi
if [[ "$*" == *'build:runtime'* ]]; then
  mkdir -p dist node_modules
  for name in server worker ssh-ws-proxy upload-recovery-backup; do printf candidate > "dist/$name.js"; done
  for dir in .next dist node_modules; do printf candidate > "$dir/version"; done
  if [ "$DEPLOY_TEST_MODE" = invalid-artifact ]; then ln -s "$APP_DIR/storage/private-data" node_modules/fixture-link; fi
fi
exit 0
`, { mode: 0o755 });
	await writeFile(path.join(bin, "node"), '#!/bin/bash\nprintf "probe %s\\n" "$*" >> "$DEPLOY_TEST_LOG"\n[ "$DEPLOY_TEST_MODE" != "probe-fail" ]\n', { mode: 0o755 });
	return { root, app, units, log, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, APP_DIR: app, APP_USER: (await import("node:os")).userInfo().username, SERVICE_NAME: "fixture-next", WORKER_SERVICE_NAME: "fixture-worker", SSH_SERVICE_NAME: "fixture-ssh-ws", SYSTEMD_UNIT_DIR: units, DEPLOY_LOCK: path.join(root, "deploy.lock"), CADDY_FILE: path.join(root, "no-caddy"), DEPLOY_TEST_LOG: log, DEPLOY_TEST_MODE: mode } };
}

async function run(env: NodeJS.ProcessEnv) {
	const child = spawn("bash", [path.resolve("deploy.sh")], { env, stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	child.stdout.on("data", chunk => { output += chunk; });
	child.stderr.on("data", chunk => { output += chunk; });
	return await new Promise<{ code: number | null; output: string }>(resolve => child.on("close", code => resolve({ code, output })));
}

describeLinux("staged deployment and recovery", () => {
	it("uses installed identities and leaves both env files confined if the aria2 unit is unavailable", async () => {
		const f = await fixture("good");
		await writeFile(path.join(f.root, "bin/aria2c"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		await writeFile(path.join(f.app, ".env.runtime"), `APP_USER=${f.env.APP_USER}\nAPP_SLUG=brand\nSERVICE_PREFIX=fixture\nARIA2_MANAGED_EXTERNALLY=false\n`);
		await writeFile(path.join(f.app, ".env.local"), "ARIA2_MANAGED_EXTERNALLY=1\nARIA2_MANAGED_EXTERNALLY=0\n");
		await writeFile(path.join(f.app, "deploy/smoke-test.sh"), '[ "$SERVICE_PREFIX" = fixture ]\n');
		const result = await run({ ...f.env, APP_USER: undefined, SERVICE_PREFIX: undefined, SERVICE_NAME: undefined, WORKER_SERVICE_NAME: undefined, SSH_SERVICE_NAME: undefined });
		expect(result.code, result.output).toBe(0);
		expect(result.output).toContain("WARNING: fixture-aria2");
		for (const file of [".env.runtime", ".env.local"]) {
			const settings = (await readFile(path.join(f.app, file), "utf8")).match(/^ARIA2_MANAGED_EXTERNALLY=.*$/gm);
			expect(settings?.length).toBeGreaterThan(0);
			expect(settings?.every(setting => setting === "ARIA2_MANAGED_EXTERNALLY=1")).toBe(true);
		}
		expect(await readFile(path.join(f.units, "fixture-aria2.service"), "utf8")).toContain("ReadWritePaths=-/var/lib/brand ");
	});
	it.each([[false, false], [true, false], [true, true]])("restores aria2 env and prior active=%s/enabled=%s state on failure", async (active, enabled) => {
		const f = await fixture("probe-fail");
		await writeFile(path.join(f.root, "bin/aria2c"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const runtime = "STORAGE_DIRECT_ACCESS_SECRET=existing\n";
		const local = active ? "ARIA2_MANAGED_EXTERNALLY=0\n" : "SAVED=value";
		await writeFile(path.join(f.app, ".env.runtime"), runtime);
		await writeFile(path.join(f.app, ".env.local"), local);
		const unit = path.join(f.units, "fixture-aria2.service");
		if (active) await writeFile(unit, "previous aria2 unit\n");
		const result = await run({ ...f.env, ARIA2_SERVICE_NAME: "fixture-aria2", WAS_ACTIVE: String(+active), WAS_ENABLED: String(+enabled) });
		expect(result.code, result.output).toBe(1);
		expect(await readFile(path.join(f.app, ".env.runtime"), "utf8")).toBe(runtime);
		expect(await readFile(path.join(f.app, ".env.local"), "utf8")).toBe(local);
		const commands = await readFile(f.log, "utf8");
		expect(commands).toContain("probe ");
		const rollback = commands.slice(commands.indexOf("probe "));
		expect(rollback).toContain(`systemctl ${active ? "restart" : "stop"} fixture-aria2`);
		expect(rollback.includes("systemctl disable fixture-aria2")).toBe(!enabled);
		if (active) expect(await readFile(unit, "utf8")).toBe("previous aria2 unit\n");
		else await expect(stat(unit)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("retains other installations' and legacy rollbacks while pruning this installation", async () => {
		const a = await fixture("good");
		const b = await fixture("good", a.root, "app two");
		const legacy = ".vcontrolhub-rollback.legacy";
		await mkdir(path.join(a.root, legacy));
		const rollbacks = async () => (await readdir(a.root)).filter(name => name.startsWith(".vcontrolhub-rollback-"));
		const first = await run(a.env);
		expect(first.code, first.output).toBe(0);
		const [other] = await rollbacks();
		await utimes(path.join(a.root, other!), 1, 1);
		for (let i = 0; i < 3; ++i) {
			const result = await run(b.env);
			expect(result.code, result.output).toBe(0);
		}
		expect(await rollbacks()).toHaveLength(3);
		expect(await rollbacks()).toContain(other);
		expect(await readdir(a.root)).toContain(legacy);
	}, 30_000);
	it("rejects links outside the captured build before stopping the live installation", async () => {
		const f = await fixture("invalid-artifact");
		const result = await run(f.env);
		expect(result.code).not.toBe(0);
		expect(result.output).toContain("Invalid link outside the captured build");
		expect(await readFile(f.log, "utf8")).not.toContain("systemctl stop");
	});
	it("leaves the live runtime and services untouched when the candidate build fails", async () => {
		const f = await fixture("build-fail");
		expect((await run(f.env)).code).toBe(41);
		for (const artifact of [".next", "dist", "node_modules"]) expect(await readFile(path.join(f.app, artifact, "version"), "utf8")).toBe("previous");
		expect(await readFile(f.log, "utf8")).not.toContain("systemctl stop");
		expect((await readdir(f.root)).some(name => name.startsWith(".vcontrolhub-build"))).toBe(false);
	});

	it("restores complete previous artifacts and custom units after a failed protocol gate", async () => {
		const f = await fixture("probe-fail");
		const result = await run(f.env);
		expect(result.code).toBe(1);
		for (const artifact of [".next", "dist", "node_modules"]) expect(await readFile(path.join(f.app, artifact, "version"), "utf8")).toBe("previous");
		expect(await readFile(path.join(f.units, "fixture-worker.service"), "utf8")).toBe("Description=custom-worker-preserved\n");
		expect(await readFile(path.join(f.app, "storage/private-data"), "utf8")).toBe("existing data");
		expect((await stat(path.join(f.app, "storage/private-data"))).mode & 0o777).toBe(0o600);
		expect((await stat(path.join(f.app, "storage"))).mode & 0o777).toBe(0o700);
		expect(await readFile(f.log, "utf8")).toContain("systemctl start fixture-next fixture-ssh-ws");
	});

	it("refuses to start over a restore whose owner is alive, and only warns about a stale one", async () => {
		const f = await fixture("good");
		const lock = path.join(f.app, ".restore.lock");
		await mkdir(lock);
		const hostname = (await import("node:os")).hostname();
		await writeFile(path.join(lock, "owner"), `pid=${process.pid}\nhost=${hostname}\nstartedAt=now\n`);
		const refused = await run(f.env);
		expect(refused.code).toBe(75);
		expect(refused.output).toContain("a restore is in progress");
		for (const artifact of [".next", "dist", "node_modules"]) expect(await readFile(path.join(f.app, artifact, "version"), "utf8")).toBe("previous");
		expect(await readFile(f.log, "utf8").catch(() => "")).not.toContain("systemctl stop");

		// PID 2^22+ is above the default pid_max, so the owner cannot be alive.
		await writeFile(path.join(lock, "owner"), `pid=${2 ** 22 + 11}\nhost=${hostname}\nstartedAt=then\n`);
		const proceeded = await run(f.env);
		expect(proceeded.output).toContain("stale restore lock");
		expect(proceeded.code).toBe(0);
	});

	it("promotes only a built candidate and keeps the old runtime available for rollback", async () => {
		const f = await fixture("good");
		const result = await run(f.env);
		expect(result.code, result.output).toBe(0);
		for (const artifact of [".next", "dist", "node_modules"]) expect(await readFile(path.join(f.app, artifact, "version"), "utf8")).toBe("candidate");
		const rollback = (await readdir(f.root)).find(name => name.startsWith(".vcontrolhub-rollback"))!;
		expect(await readFile(path.join(f.root, rollback, ".next/version"), "utf8")).toBe("previous");
		const commands = await readFile(f.log, "utf8");
		expect(commands.indexOf("npm run build:runtime")).toBeLessThan(commands.indexOf("systemctl stop"));
		expect(await readFile(path.join(f.root, "deploy.lock"), "utf8")).toBe("");
		expect(await readFile(path.join(f.units, "fixture-worker.service"), "utf8")).toBe("Description=custom-worker-preserved\n");
	});
});
