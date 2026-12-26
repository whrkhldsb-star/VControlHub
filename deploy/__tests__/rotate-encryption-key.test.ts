// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const gitBash = path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
const script = path.resolve("deploy/rotate-encryption-key.sh").replaceAll("\\", "/");
const oldKey = "original-#-$key=literal";
const original = `SERVICE_PREFIX=custom
DATABASE_URL='postgresql://db/installed'
EXTRA='$(touch should-never-run)'
ENCRYPTION_KEY="${oldKey}"
`;
const runtime = original + "RUNTIME_ONLY=1\n";
let app: string;
const installed = (name: string) => path.join(app, name);
const read = (name: string) => readFile(installed(name), "utf8");
const backups = async () => (await readdir(app)).filter(name => name.includes(".before-rotation."));

beforeEach(async () => {
  app = await mkdtemp(path.join(tmpdir(), "vch-rotate-"));
  await mkdir(installed("scripts"));
  await mkdir(installed("dist"));
  await writeFile(installed("scripts/release-migrate.mjs"), "fixture");
  await writeFile(installed("dist/seal-stored-secrets.js"), "fixture");
  await writeFile(installed(".env.local"), original, { mode: 0o600 });
  await writeFile(installed(".env.runtime"), runtime, { mode: 0o640 });
});
afterEach(async () => { await rm(app, { recursive: true, force: true }); });

// Use the actual file and phase transitions. Faults occur at specific rename, restart and command boundaries.
function run(fault = "", relay = false) {
  const result = spawnSync(bash, ["-c", `
    unset ENV_FILE RUNTIME_ENV_FILE SERVICE_PREFIX
    export APP_DIR="$PWD" DEPLOY_LOCK="$PWD/deploy.lock"
    id() { echo 0; }
    flock() { [[ "$*" == '-n 9' && $FAULT != busy ]]; }
    mv() {
      if [[ \${!#} == "$PWD/.env.runtime" ]]; then
        if [[ $FAULT == before-runtime && $(<.env.key-rotation) == dual* ]]; then return 1; fi
        if [[ $FAULT == after-install && $(<.env.key-rotation) == restart* ]]; then return 1; fi
      fi
      command mv "$@"
    }
    systemctl() {
      case "$1" in
        show)
          case "$4" in
            ActiveState) if [[ $FAULT == backup ]]; then echo activating; else echo inactive; fi ;;
            EnvironmentFiles)
              if [[ $FAULT == wrong-unit ]]; then echo /another/installation; else echo "$RUNTIME_ENV_FILE (ignore_errors=no)"; fi ;;
            User) echo service-user ;;
            *) return 1 ;;
          esac ;;
        is-active) [[ $3 != custom-aria2.service || $RELAY == 1 ]] ;;
        reset-failed) rm -f burst ;;
        restart)
          echo "$*" >> starts
          echo "$*" >> burst
          (( $(wc -l < burst) <= 3 )) || return 1
          if [[ "$*" == *custom-aria2.service* ]]; then RELAY=1; fi
          [[ $FAULT != last-restart || $(<.env.key-rotation) != restart* ]] ;;
        *) return 1 ;;
      esac
    }
    runuser() {
      [[ "$*" == '-u service-user -- node scripts/release-migrate.mjs --rotate-encryption-key' ]] || return 2
      [[ $DATABASE_URL == postgresql://db/installed && -s $DEPLOY_LOCK ]] || return 3
      for envfile in .env.local "$RUNTIME_ENV_FILE"; do
        [[ $ENCRYPTION_KEY == "$(listen_setting "$envfile" ENCRYPTION_KEY)" &&
           $ENCRYPTION_KEY_PREVIOUS == "$(listen_setting "$envfile" ENCRYPTION_KEY_PREVIOUS)" ]] || return 4
      done
      echo ran >> commands
      if [[ $FAULT == left ]]; then
        echo '[seal-stored-secrets] 10 stored value(s) still require ENCRYPTION_KEY_PREVIOUS'
      else
        echo '[seal-stored-secrets] 0 stored value(s) still require ENCRYPTION_KEY_PREVIOUS'
      fi
      [[ $FAULT != command ]]
    }
    source "$ROTATION_SCRIPT"
  `], {
    cwd: app, timeout: 60_000, encoding: "utf8",
    env: { ...process.env, ROTATION_SCRIPT: script, FAULT: fault, RELAY: relay ? "1" : "0" },
  });
  expect(result.error).toBeUndefined();
  const output = result.stdout + result.stderr;
  expect(output).not.toContain(oldKey);
  expect(output).not.toMatch(/[a-f0-9]{64}/);
  return { status: result.status, output };
}

it("resumes either split file update and a failed final restart with the same key and private originals", async () => {
  const metadata = await stat(installed(".env.runtime"));
  expect(run("before-runtime", true).status).toBe(1);
  const dual = await read(".env.local");
  const next = /^ENCRYPTION_KEY='([a-f0-9]{64})'$/m.exec(dual)?.[1];
  expect(next).toBeDefined();
  expect(dual).toContain(`ENCRYPTION_KEY_PREVIOUS='${oldKey}'`);
  expect(await read(".env.runtime")).toBe(runtime);
  expect(existsSync(installed("commands"))).toBe(false);
  const split = run("after-install");
  expect(split.status, split.output).toBe(1);
  expect(split.output).toContain("0 stored value(s) still require ENCRYPTION_KEY_PREVIOUS");
  expect(await read(".env.local")).not.toContain("ENCRYPTION_KEY_PREVIOUS");
  expect(await read(".env.runtime")).toContain(`ENCRYPTION_KEY_PREVIOUS='${oldKey}'`);
  const last = run("last-restart");
  expect(last.status, last.output).toBe(1);
  expect(last.output).toContain("0 stored value(s) still require ENCRYPTION_KEY_PREVIOUS");
  expect(await read(".env.runtime")).not.toContain("ENCRYPTION_KEY_PREVIOUS");
  const calls = await read("commands");
  const resumed = run();
  expect(resumed.status, resumed.output).toBe(0);
  expect(await read("commands")).toBe(calls);
  expect(await read("starts")).toContain("custom-aria2.service");
  const saved = await backups();
  expect(saved).toHaveLength(2);
  for (const name of saved) {
    const file = name.split(".before-rotation.")[0]!;
    const before = file === ".env.local" ? original : runtime;
    expect(await read(name)).toBe(before);
    expect(await read(file)).toBe(before.replace(/^ENCRYPTION_KEY=.*\n/m, "") + `ENCRYPTION_KEY='${next}'\n`);
    if (process.platform !== "win32") expect((await stat(installed(name))).mode & 0o777).toBe(0o600);
  }
  expect(await stat(installed(".env.runtime"))).toMatchObject({ mode: metadata.mode, uid: metadata.uid, gid: metadata.gid });
  expect(existsSync(installed("should-never-run"))).toBe(false);
  expect(existsSync(installed(".env.key-rotation"))).toBe(false);
  expect(await read("deploy.lock")).toBe("");
}, 180_000);

it("requires a successful command and an explicit zero before removing the old key", async () => {
  for (const fault of ["command", "left"]) {
    const result = run(fault);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("did not confirm zero");
    for (const file of [".env.local", ".env.runtime"]) expect(await read(file)).toContain("ENCRYPTION_KEY_PREVIOUS=");
  }
  const result = run();
  expect(result.status, result.output).toBe(0);
  expect(await read("starts")).not.toContain("aria2");
  expect(await backups()).toHaveLength(2);
}, 180_000);

it("starts the services again however often it is resumed within a minute", async () => {
  for (let interrupted = 0; interrupted < 3; interrupted += 1) expect(run("left").status).toBe(1);
  const result = run();
  expect(result.status, result.output).toBe(0);
  expect((await read("starts")).trim().split("\n")).toHaveLength(5);
}, 180_000);

it("refuses other maintenance or conflicting installed keys before touching either file", async () => {
  for (const fault of ["busy", "backup"]) expect(run(fault).status).toBe(75);
  expect(run("wrong-unit").output).toContain("Check EnvironmentFile");
  await mkdir(installed(".restore.lock"));
  expect(run().status).toBe(75);
  await rm(installed(".restore.lock"), { recursive: true });
  await writeFile(installed(".restore-files.jsonl"), "");
  expect(run().status).toBe(75);
  await rm(installed(".restore-files.jsonl"));
  await writeFile(installed(".env.runtime"), runtime.replace(oldKey, "unrelated"));
  expect(run().output).toContain("keys differ");
  expect(await read(".env.local")).toBe(original);
  expect(await backups()).toHaveLength(0);
  expect(existsSync(installed("starts"))).toBe(false);
}, 180_000);

it("rotates a single installed environment once when the units read it directly", async () => {
  await rm(installed(".env.runtime"));
  const result = run();
  expect(result.status, result.output).toBe(0);
  expect(await backups()).toHaveLength(1);
  expect(await read(".env.local")).not.toContain(oldKey);
  expect((await read("starts")).trim().split("\n")).toHaveLength(2);
}, 60_000);
