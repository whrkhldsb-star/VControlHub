import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";

/** Temporary roots of a test; the test file's afterEach removes them. */
export const roots: string[] = [];
export async function removeRoots() { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); }

// All process, build and HTTP operations below are fixtures. Git and the
// filesystem are real so a rollback must actually restore the old release.
export async function programFiles(dir: string) {
  await mkdir(path.join(dir, "scripts"), { recursive: true });
  await writeFile(path.join(dir, "scripts/check.mjs"), "");
  await writeFile(path.join(dir, "package.json"), "{}");
}

export async function fixtureCommands(root: string) {
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const commands = {
    npm: `echo "npm $* $PWD" >> "$LOG"
if [[ ( "$*" == 'ci --include=dev' || "$*" == 'run prisma:generate' || "$*" == 'run build' || "$*" == 'run build:runtime' ) && -n "$EXPECT_TOOL_ENV" ]]; then
  test -z "$TOOL_ENV" || exit 23
fi
if [[ "$*" == 'run build' && -n "$OBSERVE_ENV" ]]; then
  test ! -e .env && test ! -e .env.local && test ! -e .env.runtime && test ! -e .env.production && test ! -e .env.production.local && test ! -e .env.preview && test ! -e .env.custom || exit 24
  test "$(stat -c %a "$APP_DIR/.env.production.local")" = 600 || exit 25
  NODE_ENV=production node -e 'require(process.env.NEXT_ENV_PACKAGE).loadEnvConfig(process.cwd()); process.stdout.write(process.env.NEXT_PUBLIC_APP_TIME_ZONE)' > "$OBSERVE_ENV" || exit 26
fi
if [[ "$*" == 'run build' && -n "$STATE_DIR" ]]; then
  test ! -e "$STATE_DIR" || exit 27
  echo late-write >> "$APP_DIR/$STATE_DIR/data"
fi
if [[ "$*" == 'run build:runtime' ]]; then
  mkdir -p .next dist node_modules scripts
  for f in .next/BUILD_ID dist/server.js dist/worker.js dist/ssh-ws-proxy.js; do echo candidate > "$f"; done
  echo '{}' > package.json
fi
[[ "$FAIL" != build || "$*" != 'run build' ]]`,
    systemctl: `echo "systemctl $*" >> "$LOG"
case "$1:$4" in
  show:LoadState) echo loaded ;;
  show:ActiveState) case "$2" in *-next.service|*-ssh-ws.service) echo active;; *-aria2.service) echo "\${RELAY_STATE:-inactive}";; *) echo inactive;; esac ;;
  show:MainPID) if [[ "$FAIL" == relay && "$(cat "$APP_DIR/dist/server.js")" == candidate ]]; then echo 0; else echo "$RELAY_PID"; fi ;;
  start:*) if [[ "$FAIL" == start && -f "$APP_DIR/dist/server.js" ]] && [ "$(cat "$APP_DIR/dist/server.js")" = candidate ]; then exit 1; fi ;;
esac`,
    "systemd-analyze": 'echo "systemd-analyze $*" >> "$LOG"\n[[ "$FAIL" != analyze ]]',
    curl: "exit 0",
    chown: "exit 0",
    id: 'if [[ "$*" == "-u vch-release-build" ]]; then echo 12345; else exec /usr/bin/id "$@"; fi',
    runuser: 'shift 3; exec "$@"',
  };
  for (const [name, content] of Object.entries(commands)) {
    await writeFile(path.join(bin, name), "#!/bin/bash\n" + content + "\n", { mode: 0o755 });
  }
  return { NEXT_ENV_PACKAGE: fileURLToPath(import.meta.resolve("@next/env")), PATH: bin + ":" + process.env.PATH, LOG: path.join(root, "calls"), DEPLOY_LOCK: path.join(root, "deploy.lock"),
    SYSTEMD_UNIT_DIR: path.join(root, "units"), SKIP_PRE_BACKUP: "1", SKIP_DB_SETUP: "1", DOMAIN: "", CHECK_PUBLIC_URL: "", CADDY_FILE: path.join(root, "no-caddyfile"), FAIL: "" };
}

export async function invoke(app: string, env: Record<string, string>, driver = path.resolve("deploy/upgrade.sh")) {
  return new Promise<{ code: number | null; text: string }>((resolve) => {
    const child = spawn("bash", [driver], {
      env: { ...process.env, APP_DIR: app, ...env },
    });
    let text = "";
    child.stdout.on("data", chunk => { text += chunk; });
    child.stderr.on("data", chunk => { text += chunk; });
    child.on("close", code => resolve({ code, text }));
  });
}

export async function runUpgrade(envFile: string, extraEnv: Record<string, string> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "vch-upgrade-"));
  roots.push(root);
  const app = path.join(root, "app");
  await mkdir(path.join(app, "deploy"), { recursive: true });
  await mkdir(path.join(app, "dist"));
  await programFiles(app);
  await mkdir(path.join(app, "storage"));
  await writeFile(path.join(app, "storage", "customer-file"), "retained");
  await writeFile(path.join(app, "dist/server.js"), "old");
  await writeFile(path.join(app, "deploy/check.sh"), '#!/bin/bash\nprintf "DOMAIN=%s\\nCHECK=%s\\n" "$DOMAIN" "$CHECK_PUBLIC_URL" > "$SEEN"\n[[ "$FAIL" != health ]]\n', { mode: 0o755 });
  await writeFile(path.join(app, ".env.local"), envFile, { mode: 0o600 });
  const env = await fixtureCommands(root);
  const seen = path.join(root, "seen");
  const result = await invoke(app, { ...env, SKIP_PULL: "1", SEEN: seen, ...extraEnv });
  return { ...result, app, log: await readFile(env.LOG, "utf8").catch(() => ""), seen: await readFile(seen, "utf8").catch(() => "") };
}
