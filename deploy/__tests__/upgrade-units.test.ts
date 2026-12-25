// @vitest-environment node
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureCommands, invoke, programFiles, removeRoots, roots } from "./upgrade-fixture";

afterEach(removeRoots);
const describeLinux = process.platform === "linux" ? describe : describe.skip;

const templates = path.resolve("deploy/systemd");
// The start check older upgrades added as a drop-in, byte for byte.
const aria2Check = `[Service]
ExecStartPre=/usr/bin/env node --input-type=module -e "import fs from 'node:fs'; if (fs.existsSync('deploy/check-aria2-secret.mjs')) await import('./deploy/check-aria2-secret.mjs')"
`;

/** What the release's template gives for the fixture installation. */
async function rendered(template: string, app: string, node: string) {
  const values: Record<string, string> = {
    SITE_NAME: "Lab", APP_DIR: app, RUNTIME_ENV_FILE: `${app}/.env.runtime`, SYSTEMD_PATH: "/usr/bin:/bin", NODE_BIN: node,
    NEXT_PORT: "4100", SSH_WS_PORT: "4101", APP_USER: "svc", APP_SLUG: "vcontrolhub", SERVICE_PREFIX: "vcontrolhub",
    QUICK_SERVICE_READ_WRITE_PATHS: "", ARIA2_DATA_READ_WRITE_PATHS: "", BACKUP_DIR: "/var/backups/vcontrolhub",
  };
  const text = await readFile(path.join(templates, `vcontrolhub-${template}.example`), "utf8");
  return text.replace(/\{\{([A-Z_]+)\}\}/g, (_, name: string) => values[name]!);
}

/** The units an installer of the autumn wrote: no UMask, no start check, BACKUP_DIR fixed in the backup unit. */
function olderUnits(app: string, node: string, root: string, port = "4100") {
  const paths = `/var/lib/vcontrolhub /var/backups/vcontrolhub /tmp ${app}/.next ${app}/uploads ${app}/storage ${app}/downloads ${app}/backups ${app}/logs`;
  const service = (description: string, lines: string) => `[Unit]\nDescription=Lab ${description}\nAfter=network-online.target postgresql.service\n` +
    `Wants=network-online.target\n\n[Service]\nType=simple\nWorkingDirectory=${app}\nEnvironmentFile=${app}/.env.runtime\n` +
    `Environment=NODE_ENV=production\n${lines}\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=multi-user.target\n`;
  return {
    "vcontrolhub-next.service": service("Next.js application", `Environment=VCONTROLHUB_WORKERS_DISABLED=true\nEnvironment=PORT=${port}\n` +
      `Environment=PATH=/usr/bin:/bin\nExecStart=${node} ${app}/dist/server.js\nUser=svc\nGroup=svc\nMemoryMax=2G\n` +
      `ReadWritePaths=${paths} ${root}/media -${root}/gone`),
    "vcontrolhub-worker.service": service("background worker", `Environment=PATH=/usr/bin:/bin\nExecStart=${node} ${app}/dist/worker.js\n` +
      `User=svc\nGroup=svc\nReadWritePaths=${paths}`),
    "vcontrolhub-ssh-ws.service": service("SSH WebSocket proxy", `Environment=SSH_WS_PORT=4101\nEnvironment=PATH=/usr/bin:/bin\n` +
      `ExecStart=${node} ${app}/dist/ssh-ws-proxy.js\nDynamicUser=true\nUser=svc-gateway\nGroup=svc-gateway\nReadWritePaths=/tmp`),
  };
}

type Installation = { port?: string; fail?: string; env?: (root: string) => string; setup?: (root: string, units: string) => Promise<void> };

/** An installation with older units, upgraded from its own source tree; env adds settings, setup runs just before. */
async function upgradeInstallation({ port = "4100", fail = "", env: settings = () => "", setup = async () => {} }: Installation = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "vch-upgrade-units-"));
  roots.push(root);
  const app = path.join(root, "app");
  await mkdir(path.join(app, "deploy/systemd"), { recursive: true });
  await mkdir(path.join(app, "dist"));
  await programFiles(app);
  await writeFile(path.join(app, "dist/server.js"), "old");
  await writeFile(path.join(app, "deploy/check.sh"), '#!/bin/bash\n[[ "$FAIL" != health ]]\n', { mode: 0o755 });
  for (const name of await readdir(templates)) await copyFile(path.join(templates, name), path.join(app, "deploy/systemd", name));
  await writeFile(path.join(app, ".env.local"), 'DOMAIN=""\nSITE_NAME="Lab"\nNEXT_PORT=4100\nSSH_WS_PORT=4101\n' + settings(root), { mode: 0o600 });
  await mkdir(path.join(root, "media"));
  const node = path.join(root, "node-bin/node");
  await mkdir(path.dirname(node));
  await writeFile(node, "#!/bin/sh\n", { mode: 0o755 });
  const env = await fixtureCommands(root);
  const units = env.SYSTEMD_UNIT_DIR;
  await mkdir(path.join(units, "vcontrolhub-next.service.d"), { recursive: true });
  await mkdir(path.join(units, "vcontrolhub-worker.service.d"));
  const before: Record<string, string> = {
    ...olderUnits(app, node, root, port),
    "vcontrolhub-next.service.d/25-vcontrolhub-aria2-check.conf": aria2Check,
    "vcontrolhub-next.service.d/90-local.conf": "[Service]\nNice=5\n",
    "vcontrolhub-worker.service.d/25-vcontrolhub-aria2-check.conf": aria2Check + "Environment=EDITED=1\n",
  };
  for (const [name, text] of Object.entries(before)) await writeFile(path.join(units, name), text);
  await setup(root, units);
  const result = await invoke(app, { ...env, SKIP_PULL: "1", FAIL: fail });
  const unit = (name: string) => readFile(path.join(units, name), "utf8").catch(() => null);
  return { ...result, root, app, node, units, before, unit, log: await readFile(env.LOG, "utf8") };
}

describeLinux("the systemd units an upgrade writes", () => {
  it("are what the templates of the new release give for this installation", async () => {
    const run = await upgradeInstallation();
    expect(run.code, run.text).toBe(0);
    const next = await rendered("next.service", run.app, run.node);
    // The installed unit's path an administrator added and that exists stays writable; one that is gone does not.
    expect(await run.unit("vcontrolhub-next.service")).toBe(next.replace(/^(ReadWritePaths=.*)$/m, `$1 ${run.root}/media`));
    for (const role of ["worker", "ssh-ws"]) {
      expect(await run.unit(`vcontrolhub-${role}.service`)).toBe(await rendered(`${role}.service`, run.app, run.node));
    }
    // The installer makes the nightly backup; the installation had none, so it is added and scheduled.
    for (const kind of ["service", "timer"]) {
      expect(await run.unit(`vcontrolhub-backup.${kind}`)).toBe(await rendered(`backup.${kind}`, run.app, run.node));
    }
    expect(run.log).toContain("systemctl enable --now vcontrolhub-backup.timer");
    // A unit the installation does not have is not added.
    expect(await run.unit("vcontrolhub-aria2.service")).toBeNull();
    expect(run.log).toContain("systemd-analyze verify");
  });

  it("keep the administrator's drop-ins, drop only the start check older upgrades wrote, and keep the replaced files", async () => {
    const run = await upgradeInstallation();
    expect(run.code, run.text).toBe(0);
    expect(await run.unit("vcontrolhub-next.service.d/25-vcontrolhub-aria2-check.conf")).toBeNull();
    for (const kept of ["vcontrolhub-next.service.d/90-local.conf", "vcontrolhub-worker.service.d/25-vcontrolhub-aria2-check.conf"]) {
      expect(await run.unit(kept)).toBe(run.before[kept]);
    }
    const [archive] = await readdir(path.join(run.app, "dist.releases"));
    const saved = path.join(run.app, "dist.releases", archive!, "systemd-units");
    for (const name of Object.keys(olderUnits(run.app, run.node, run.root))) {
      expect(await readFile(path.join(saved, name), "utf8")).toBe(run.before[name]);
    }
    expect(await readFile(path.join(saved, "vcontrolhub-next.service.d/25-vcontrolhub-aria2-check.conf"), "utf8")).toBe(aria2Check);
    // A line neither release's template holds is named once, with where such a setting belongs.
    expect(run.text).toContain("vcontrolhub-next.service: MemoryMax=2G");
    expect(run.text).toContain("systemctl edit");
  });

  it("are what they were before when the upgrade fails after the switch", async () => {
    // Modes no folder the upgrade makes has: putting back the files must not change the folders around them.
    const folders = (units: string) => [units, path.join(units, "vcontrolhub-next.service.d")];
    const run = await upgradeInstallation({ fail: "health", setup: async (_root, units) => { for (const dir of folders(units)) await chmod(dir, 0o751); } });
    expect(run.code).not.toBe(0);
    for (const dir of folders(run.units)) expect((await stat(dir)).mode & 0o777).toBe(0o751);
    expect(await readFile(path.join(run.app, "dist/server.js"), "utf8")).toBe("old");
    for (const [name, text] of Object.entries(run.before)) expect(await run.unit(name)).toBe(text);
    expect(await run.unit("vcontrolhub-backup.service")).toBeNull();
    expect(await run.unit("vcontrolhub-backup.timer")).toBeNull();
    expect(run.log.trim().split("\n").at(-1)).toBe("systemctl start vcontrolhub-next.service vcontrolhub-ssh-ws.service");
  });

  it("stop the upgrade while the services still run when systemd refuses one", async () => {
    const run = await upgradeInstallation({ fail: "analyze" });
    expect(run.code).not.toBe(0);
    expect(run.text).toContain("systemd-analyze refused the units of this release");
    expect(run.log).not.toContain("systemctl stop");
    for (const [name, text] of Object.entries(run.before)) expect(await run.unit(name)).toBe(text);
    expect(await run.unit("vcontrolhub-backup.service")).toBeNull();
  });

  it("stay as they were, and the upgrade says so, when the environment file names another port", async () => {
    const run = await upgradeInstallation({ port: "4200" });
    expect(run.code, run.text).toBe(0);
    expect(run.text).toContain("The systemd units were left as they are: NEXT_PORT");
    for (const [name, text] of Object.entries(run.before)) expect(await run.unit(name)).toBe(text);
    expect(run.log).not.toContain("daemon-reload");
  });
});

describeLinux("the file history of an older installation", () => {
  // Root stands for the account the test runs as: where the upgrade asks find for root's files, it gets the test's.
  async function asRoot(root: string) {
    await writeFile(path.join(root, "bin/find"), '#!/bin/bash\nargs=()\nfor arg in "$@"; do [[ ${prev:-} == -uid && $arg == 0 ]] && arg=$(id -u); args+=("$arg"); prev=$arg; done\nexec /usr/bin/find "${args[@]}"\n', { mode: 0o755 });
    await writeFile(path.join(root, "bin/chown"), '#!/bin/bash\necho "chown $*" >> "$LOG"\n', { mode: 0o755 });
  }

  it("goes back to the service's account where root still owns it, and nothing outside it does", async () => {
    const run = await upgradeInstallation({
      env: root => `FILE_VERSION_DIR="${root}/file-versions"\nSTORAGE_ROOT="${root}/storage"\n`,
      setup: async root => {
        await mkdir(path.join(root, "file-versions/node-1/entry-1"), { recursive: true });
        await writeFile(path.join(root, "file-versions/node-1/entry-1/blob"), "v1");
        await mkdir(path.join(root, "storage/owner"), { recursive: true });
        await asRoot(root);
      },
    });
    expect(run.code, run.text).toBe(0);
    const history = path.join(run.root, "file-versions");
    const entries = [history, `${history}/node-1`, `${history}/node-1/entry-1`, `${history}/node-1/entry-1/blob`];
    expect(run.log).toContain(`chown -h -- svc: ${entries.join(" ")}\n`);
    expect(run.log).not.toContain(path.join(run.root, "storage"));
    expect(run.text).toContain(`Gave what root still owned in ${history} to svc`);
    // While the services were stopped.
    expect(run.log.indexOf("chown -h")).toBeGreaterThan(run.log.indexOf("systemctl stop"));
    expect(run.log.indexOf("chown -h")).toBeLessThan(run.log.lastIndexOf("systemctl start"));
  });

  it("stays as it is where it shares files with the storage", async () => {
    const run = await upgradeInstallation({
      env: root => `FILE_VERSION_DIR="${root}/data"\nSTORAGE_ROOT="${root}/data/storage"\n`,
      setup: async root => {
        await mkdir(path.join(root, "data/storage"), { recursive: true });
        await asRoot(root);
      },
    });
    expect(run.code, run.text).toBe(0);
    expect(run.log).not.toContain("chown");
    expect(run.text).toContain("it shares files with");
  });
});
