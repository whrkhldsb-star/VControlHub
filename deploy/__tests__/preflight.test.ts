import { spawn } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The scripts under test (check/preflight/install/uninstall/package) are bash
// entrypoints of the Linux installer chain (systemd/apt); they cannot execute
// on Windows and are gated by the Linux CI job.
const describeOrSkip = process.platform === "win32" ? describe.skip : describe;

async function runScript(
  script: string,
  args: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    args?: string[];
    timeoutMs?: number;
  },
) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve) => {
      const child = spawn("bash", [script, ...(args.args ?? [])], {
        cwd: args.cwd,
        env: args.env,
      });
      const timer = args.timeoutMs
        ? setTimeout(() => {
            child.kill("SIGTERM");
          }, args.timeoutMs)
        : undefined;
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    },
  );
}

async function runPreflight(args: {
  appDir: string;
  envFile?: string;
  extraEnv?: NodeJS.ProcessEnv;
}) {
  const repoRoot = path.resolve(__dirname, "../..");
  const script = path.join(repoRoot, "deploy/preflight.sh");

  return runScript(script, {
    cwd: repoRoot,
    env: {
      ...process.env,
      APP_DIR: args.appDir,
      ENV_FILE: args.envFile ?? path.join(args.appDir, ".env.local"),
      SKIP_PORT_CHECK: "1",
      ...args.extraEnv,
    },
  });
}

async function makeAppDir() {
  const appDir = await mkdtemp(path.join(tmpdir(), "whrkhldsb-preflight-"));
  await writeFile(path.join(appDir, "package.json"), '{"name":"vcontrolhub"}');
  await mkdir(path.join(appDir, "deploy/systemd"), { recursive: true });
  await writeFile(path.join(appDir, "deploy/install.sh"), "#!/bin/bash\n");
  await writeFile(path.join(appDir, "deploy/systemd/vcontrolhub-next.service.example"), "[Unit]\n");
  for (const dir of [
    "storage",
    "tmp",
    "uploads",
    "downloads",
    "backups",
    "logs",
  ]) {
    await writeFile(path.join(appDir, dir), "placeholder").catch(
      async () => undefined,
    );
    await rm(path.join(appDir, dir), { force: true, recursive: true });
  }
  return appDir;
}

async function writeValidEnv(envFile: string, extraLines: string[] = []) {
  const dbUrlKey = "DATABASE_" + "URL";
  const sessionSecretKey = "AUTH_SESSION_" + "SECRET";
  const initialPasswordKey = "ADMIN_INITIAL_" + "PASSWORD";
  const sshWsSecretKey = "SSH_WS_" + "SECRET";
  const storageSecretKey = "STORAGE_DIRECT_ACCESS_" + "SECRET";
  const encryptionKey = "ENCRYPTION_" + "KEY";
  await writeFile(
    envFile,
    [
      `${dbUrlKey}="postgresql://preflight_user@127.0.0.1:5432/preflight"`,
      `${sessionSecretKey}="0123456789abcdef0123456789abcdef"`,
      `${initialPasswordKey}="portable_initial_value"`,
      `${sshWsSecretKey}="0123456789abcdef0123456789abcdef"`,
      `${storageSecretKey}="fedcba9876543210fedcba9876543210"`,
      `${encryptionKey}="abcdef0123456789abcdef0123456789"`,
      ...extraLines,
      "",
    ].join("\n"),
  );
  await chmod(envFile, 0o600);
}

describeOrSkip("deploy/check.sh", () => {
  it("can run static checks before services are restarted", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    await writeValidEnv(envFile);
    await Promise.all([
      mkdir(path.join(appDir, "dist"), { recursive: true }),
      mkdir(path.join(appDir, "storage"), { recursive: true }),
      mkdir(path.join(appDir, "tmp"), { recursive: true }),
      mkdir(path.join(appDir, "uploads"), { recursive: true }),
      mkdir(path.join(appDir, "downloads"), { recursive: true }),
      mkdir(path.join(appDir, "backups"), { recursive: true }),
      mkdir(path.join(appDir, "logs"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(appDir, "dist/server.js"), "console.log('server')\n"),
      writeFile(path.join(appDir, "dist/worker.js"), "console.log('worker')\n"),
      writeFile(
        path.join(appDir, "dist/ssh-ws-proxy.js"),
        "console.log('ssh-ws')\n",
      ),
    ]);

    try {
      const result = await runScript(path.join(repoRoot, "deploy/check.sh"), {
        cwd: repoRoot,
        env: {
          ...process.env,
          APP_DIR: appDir,
          ENV_FILE: envFile,
          SKIP_LIVE_CHECKS: "1",
        },
      });

      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.stderr).toContain("Skipping live service and HTTP checks");
      expect(result.stdout).toContain("Check completed");
      expect(result.stdout + result.stderr).not.toContain(
        "portable_initial_value",
      );
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });
});
describeOrSkip("deploy/check.sh ports", () => {
  it("checks the port the install configured, not 3000", async () => {
    // .env.runtime (preferred) leaves the ports out; NEXT_PORT lives in
    // .env.local. A fresh shell's check went to 127.0.0.1:3000.
    const repoRoot = path.resolve(__dirname, "../..");
    const appDir = await makeAppDir();
    const bin = path.join(appDir, "stub-bin");
    try {
      await writeValidEnv(path.join(appDir, ".env.runtime"));
      await writeFile(path.join(appDir, ".env.local"), 'NEXT_PORT="39991"\nSSH_WS_PORT="39992"\n');
      for (const dir of ["dist", "storage", "tmp", "uploads", "downloads", "backups", "logs"]) await mkdir(path.join(appDir, dir), { recursive: true });
      for (const name of ["server.js", "worker.js", "ssh-ws-proxy.js"]) await writeFile(path.join(appDir, "dist", name), "\n");
      await mkdir(bin, { recursive: true });
      const urls = path.join(appDir, "urls.log");
      await writeFile(path.join(bin, "curl"), `#!/bin/bash\necho "\${@: -1}" >> ${JSON.stringify(urls)}\nprintf 200\n`);
      await writeFile(path.join(bin, "systemctl"), "#!/bin/bash\nexit 1\n");
      await writeFile(path.join(bin, "node"), "#!/bin/bash\nexit 0\n");
      for (const name of ["curl", "systemctl", "node"]) await chmod(path.join(bin, name), 0o755);

      const result = await runScript(path.join(repoRoot, "deploy/check.sh"), {
        cwd: repoRoot,
        env: { ...process.env, APP_DIR: appDir, PATH: `${bin}:${process.env.PATH}`, SERVICE_PREFIX: "vch-check-test" },
      });

      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(await readFile(urls, "utf8")).toContain("http://127.0.0.1:39991/login");
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });
});
describeOrSkip("deploy/preflight.sh", () => {
  const dbUrlKey = "DATABASE_" + "URL";
  const sessionSecretKey = "AUTH_SESSION_" + "SECRET";
  const initialPasswordKey = "ADMIN_INITIAL_" + "PASSWORD";

  it("fails clearly when the environment file is missing", async () => {
    const appDir = await makeAppDir();
    try {
      const result = await runPreflight({ appDir });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("Missing environment file");
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });

  it("rejects placeholder production secrets without printing secret values", async () => {
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    await writeFile(
      envFile,
      [
        `${dbUrlKey}="REPLACE_WITH_DATABASE_URL"`,
        `${sessionSecretKey}="REPLACE_WITH_AUTH_VALUE"`,
        `${initialPasswordKey}="REPLACE_WITH_ADMIN_VALUE"`,
        "",
      ].join("\n"),
    );
    await chmod(envFile, 0o600);

    try {
      const result = await runPreflight({ appDir, envFile });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(
        "DATABASE_URL still contains a placeholder",
      );
      expect(result.stderr).not.toContain("REPLACE_WITH_AUTH_VALUE");
      expect(result.stderr).not.toContain("REPLACE_WITH_ADMIN_VALUE");
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });

  it("accepts a CRLF-saved env file whose parsed values are clean", async () => {
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    // A CRLF-saved file: load_install_settings strips the trailing \r from
    // each line, so the parsed values are clean and preflight must pass.
    await writeFile(
      envFile,
      [
        `${dbUrlKey}="postgresql://preflight_user@127.0.0.1:5432/preflight"`,
        `${sessionSecretKey}="0123456789abcdef0123456789abcdef"`,
        `${initialPasswordKey}="portable_initial_value"`,
        `SSH_WS_SECRET="0123456789abcdef0123456789abcdef"`,
        `STORAGE_DIRECT_ACCESS_SECRET="fedcba9876543210fedcba9876543210"`,
        `ENCRYPTION_KEY="abcdef0123456789abcdef0123456789"`,
        "",
      ].join("\r\n"),
    );
    await chmod(envFile, 0o600);

    try {
      const result = await runPreflight({ appDir, envFile });
      expect(result.code, result.stdout + result.stderr).toBe(0);
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });

  it("fails when a secret value carries an embedded carriage return", async () => {
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    await writeFile(
      envFile,
      [
        `${dbUrlKey}="postgresql://preflight_user@127.0.0.1:5432/preflight"`,
        `${sessionSecretKey}="0123456789abcdef0123456789abcde\r f"`,
        `${initialPasswordKey}="portable_initial_value"`,
        `SSH_WS_SECRET="0123456789abcdef0123456789abcdef"`,
        `STORAGE_DIRECT_ACCESS_SECRET="fedcba9876543210fedcba9876543210"`,
        `ENCRYPTION_KEY="abcdef0123456789abcdef0123456789"`,
        "",
      ].join("\n"),
    );
    await chmod(envFile, 0o600);

    try {
      const result = await runPreflight({ appDir, envFile });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("carriage return");
      expect(result.stderr).toContain("AUTH_SESSION_SECRET");
      expect(result.stdout + result.stderr).not.toContain("0123456789abcdef0123456789abcde");
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });

  it("fails on leading or trailing whitespace in secret values", async () => {
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    // load_install_settings strips unquoted trailing spaces, so use a quoted
    // value with a trailing space (the parser keeps it) to exercise the check.
    await writeFile(
      envFile,
      [
        `${dbUrlKey}="postgresql://preflight_user@127.0.0.1:5432/preflight"`,
        `${sessionSecretKey}="0123456789abcdef0123456789abcdef"`,
        `${initialPasswordKey}="portable_initial_value"`,
        `SSH_WS_SECRET="0123456789abcdef0123456789abcde "`,
        `STORAGE_DIRECT_ACCESS_SECRET="fedcba9876543210fedcba9876543210"`,
        `ENCRYPTION_KEY="abcdef0123456789abcdef0123456789"`,
        "",
      ].join("\n"),
    );
    await chmod(envFile, 0o600);

    try {
      const result = await runPreflight({ appDir, envFile });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("leading or trailing whitespace");
      expect(result.stderr).toContain("SSH_WS_SECRET");
      expect(result.stdout + result.stderr).not.toContain("0123456789abcdef0123456789abcde");
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });

  it("rejects unsafe production demo flags without printing unrelated secret values", async () => {
    const unsafeFlags = [
      "ENABLE_DEMO_FALLBACK",
      "AUTH_DEMO_FALLBACK",
      "SERVER_DEMO_FALLBACK",
      "STORAGE_DEMO_FALLBACK",
      "COMMAND_DEMO_FALLBACK",
      "SEED_DEMO_DATA",
    ];

    for (const flag of unsafeFlags) {
      const appDir = await makeAppDir();
      const envFile = path.join(appDir, ".env.local");
      await writeValidEnv(envFile, [
        "ENABLE_DEMO_FALLBACK=false",
        `${flag}=true`,
      ]);

      try {
        const result = await runPreflight({ appDir, envFile });
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain(`${flag}=true`);
        expect(result.stderr).toContain("unsafe for production");
        expect(result.stdout + result.stderr).not.toContain(
          "portable_initial_value",
        );
      } finally {
        await rm(appDir, { force: true, recursive: true });
      }
    }
  });

  it("passes with production-safe required env and creates runtime directories", async () => {
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    await writeValidEnv(envFile, ["ENABLE_DEMO_FALLBACK=false"]);

    try {
      const result = await runPreflight({ appDir, envFile });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Preflight completed");
      await expect(
        readFile(path.join(appDir, "storage", ".gitkeep"), "utf8"),
      ).resolves.toBe("");
      expect(result.stdout + result.stderr).not.toContain(
        "portable_initial_value",
      );
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });

  it("upgrade script renders an offline DESTDIR without dumping the database it does not change, then delegates to install", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    const binDir = path.join(appDir, "bin");
    const logFile = path.join(appDir, "calls.log");
    await writeValidEnv(envFile);
    await mkdir(binDir, { recursive: true });
    await writeFile(
      path.join(binDir, "pg_dump"),
      `#!/usr/bin/env bash\nprintf 'backup %s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
    );
    await writeFile(path.join(binDir, "gzip"), "#!/usr/bin/env bash\ncat\n");
    await writeFile(
      path.join(binDir, "du"),
      "#!/usr/bin/env bash\nprintf '1K\\t%s\\n' \"$2\"\n",
    );
    await writeFile(path.join(binDir, "find"), "#!/usr/bin/env bash\nexit 0\n");
    await writeFile(
      path.join(binDir, "rsync"),
      `#!/usr/bin/env bash\nprintf 'rsync %s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
    );
    await writeFile(
      path.join(binDir, "id"),
      '#!/usr/bin/env bash\nif [ "$1" = "-u" ]; then printf \'0\\n\'; else exit 0; fi\n',
    );
    await writeFile(
      path.join(binDir, "useradd"),
      `#!/usr/bin/env bash\nprintf 'unexpected useradd %s\\n' "$*" >> ${JSON.stringify(logFile)}\nexit 99\n`,
    );
    await writeFile(path.join(binDir, "chown"), "#!/usr/bin/env bash\nexit 0\n");
    await mkdir(path.join(appDir, "scripts"), { recursive: true });
    await mkdir(path.join(appDir, "deploy/systemd"), { recursive: true });
    await mkdir(path.join(appDir, "deploy"), { recursive: true });
    await mkdir(path.join(appDir, "fake-root/etc/apache2/sites-available"), { recursive: true });
    await mkdir(path.join(appDir, "fake-root/etc/apache2/sites-enabled"), { recursive: true });
    await writeFile(
      path.join(appDir, "scripts/backup-db.sh"),
      `#!/usr/bin/env bash\nprintf 'backup %s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
    );
    await writeFile(
      path.join(appDir, "deploy/systemd/vcontrolhub-next.service.example"),
      "[Unit]\nDescription=test next\n[Service]\nWorkingDirectory={{APP_DIR}}\nEnvironmentFile={{RUNTIME_ENV_FILE}}\nUser={{APP_USER}}\nGroup={{APP_USER}}\nExecStart=/bin/true\n",
    );
    await writeFile(
      path.join(appDir, "deploy/systemd/vcontrolhub-worker.service.example"),
      "[Unit]\nDescription=test worker\n[Service]\nWorkingDirectory={{APP_DIR}}\nEnvironmentFile={{RUNTIME_ENV_FILE}}\nUser={{APP_USER}}\nGroup={{APP_USER}}\nExecStart=/bin/true\n",
    );
    await writeFile(
      path.join(appDir, "deploy/systemd/vcontrolhub-ssh-ws.service.example"),
      "[Unit]\nDescription=test ws\n[Service]\nWorkingDirectory={{APP_DIR}}\nEnvironmentFile={{RUNTIME_ENV_FILE}}\nUser={{APP_USER}}\nGroup={{APP_USER}}\nExecStart=/bin/true\n",
    );
    await writeFile(
      path.join(appDir, "deploy/apache-next-proxy.example.conf"),
      "<VirtualHost *:80>\nServerName {{SERVER_NAME}}\nProxyPass / http://{{NEXT_HOST}}:{{NEXT_PORT}}/\nProxyPass /ssh ws://{{SSH_WS_HOST}}:{{SSH_WS_PORT}}/\n</VirtualHost>\n",
    );
    await chmod(path.join(appDir, "scripts/backup-db.sh"), 0o755);
    await writeFile(
      path.join(binDir, "npm"),
      `#!/usr/bin/env bash\nprintf 'npm %s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
    );
    await writeFile(
      path.join(binDir, "systemctl"),
      `#!/usr/bin/env bash\nprintf 'systemctl %s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
    );
    await writeFile(
      path.join(binDir, "install"),
      `#!/usr/bin/env bash\nprintf 'install %s\\n' "$*" >> ${JSON.stringify(logFile)}\n/bin/install "$@"\n`,
    );
    await writeFile(
      path.join(binDir, "a2enmod"),
      "#!/usr/bin/env bash\nexit 0\n",
    );
    // The line install.sh reads the address from (`ip -4 addr show scope
    // global`). A bare address matched nothing there, and the script went on
    // to ask ifconfig.me: the test passed only where that host was reachable.
    await writeFile(
      path.join(binDir, "ip"),
      '#!/usr/bin/env bash\nprintf "    inet 203.0.113.31/24 brd 203.0.113.255 scope global eth0\\n"\n',
    );
    await writeFile(
      path.join(binDir, "apache2"),
      "#!/usr/bin/env bash\nexit 0\n",
    );
    await writeFile(
      path.join(binDir, "apachectl"),
      "#!/usr/bin/env bash\nexit 0\n",
    );
    for (const command of [
      "pg_dump",
      "gzip",
      "du",
      "find",
      "rsync",
      "id",
      "useradd",
      "chown",
      "npm",
      "systemctl",
      "install",
      "a2enmod",
      "ip",
      "apache2",
      "apachectl",
    ]) {
      await chmod(path.join(binDir, command), 0o755);
    }

    try {
      const result = await runScript(path.join(repoRoot, "deploy/upgrade.sh"), {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          APP_DIR: appDir,
          ENV_FILE: envFile,
          SKIP_PACKAGES: "1",
          SKIP_RESTART: "1",
          SKIP_POST_CHECK: "1",
          SKIP_BUILD: "1",
          SKIP_DB_SETUP: "1",
          SKIP_CADDY: "1",
          DESTDIR: path.join(appDir, "fake-root"),
          INSTALL_SYSTEMD_UNITS: "1",
        },
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      // SKIP_DB_SETUP=1 applies no migration, so neither pg_dump nor backup-db.sh runs.
      await expect(readFile(logFile, "utf8").catch(() => "")).resolves.not.toMatch(/^backup\b/m);
      expect(result.stdout + result.stderr).not.toContain(
        "portable_initial_value",
      );
      // The address of the local interface, not one learned from the network.
      await expect(
        readFile(path.join(appDir, "fake-root/etc/apache2/sites-available/next-proxy.conf"), "utf8"),
      ).resolves.toContain("ServerName 203.0.113.31\n");
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });

  it("refuses to install systemd templates with service keys under Unit", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    const fakeRoot = path.join(appDir, "fake-root");
    const binDir = path.join(appDir, "bin");
    await writeValidEnv(envFile);
    await Promise.all([
      mkdir(binDir, { recursive: true }),
      mkdir(path.join(fakeRoot, "etc/systemd/system"), { recursive: true }),
      mkdir(path.join(appDir, "deploy/systemd"), { recursive: true }),
    ]);

    await writeFile(
      path.join(appDir, "deploy/systemd/vcontrolhub-next.service.example"),
      "[Unit]\nWorkingDirectory=/tmp\n[Service]\nExecStart=/bin/true\n",
    );
    await writeFile(
      path.join(appDir, "deploy/systemd/vcontrolhub-ssh-ws.service.example"),
      "[Unit]\nDescription=ok\n[Service]\nExecStart=/bin/true\n",
    );
    for (const command of [
      "id",
      "useradd",
      "apt-get",
      "curl",
      "gpg",
      "chown",
      "install",
      "caddy",
      "rsync",
      "git",
      "sleep",
      "systemctl",
      "node",
      "npm",
      "npx",
      "systemd-analyze",
      "systemctl",
    ]) {
      let body = "#!/usr/bin/env bash\nexit 0\n";
      if (command === "id")
        body =
          '#!/usr/bin/env bash\nif [ "$1" = "-u" ]; then printf \'0\\n\'; else exit 0; fi\n';
      if (command === "node")
        body =
          "#!/usr/bin/env bash\nif [ \"$1\" = \"-p\" ]; then printf '22\\n'; else printf 'node\\n'; fi\n";
      await writeFile(path.join(binDir, command), body);
      await chmod(path.join(binDir, command), 0o755);
    }

    try {
      const result = await runScript(path.join(repoRoot, "deploy/install.sh"), {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${binDir}:/usr/bin:/bin`,
          APP_DIR: appDir,
          ENV_FILE: envFile,
          SOURCE_DIR: repoRoot,
          DESTDIR: fakeRoot,
          SKIP_PACKAGES: "1",
          SKIP_RESTART: "1",
          INSTALL_SYSTEMD_UNITS: "1",
          SKIP_BUILD: "1",
          SKIP_DB_SETUP: "1",
          SKIP_CADDY: "1",
        },
      });

      expect(result.code).not.toBe(0);
      expect(result.stderr + result.stdout).toContain(
        "service-only keys must be under [Service]",
      );
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });
});

it("deploy/install.sh installs and enables Docker Engine during normal first install unless explicitly skipped", async () => {
  const script = await readFile(path.resolve(__dirname, "../install.sh"), "utf8");
  const pathInventory = await readFile(path.resolve(__dirname, "../lib/quick-service-paths.sh"), "utf8");
  const render = await readFile(path.resolve(__dirname, "../lib/render-host.sh"), "utf8");

  expect(script).toContain('SKIP_DOCKER="${SKIP_DOCKER:-0}"');
  expect(render).toContain("quick_service_read_write_paths");
  for (const command of [
    "install_docker() {", "apt-get install -y docker.io", "systemctl enable --now docker", "docker info",
    "add_app_user_to_docker_group() {", 'usermod -aG docker "${APP_USER}"',
    "prepare_quick_service_storage() {",
    "Skipping Docker Engine installation (SKIP_DOCKER=1)", "Skipping Docker Engine installation for DESTDIR isolated install",
  ]) expect(script).toContain(command);
  for (const item of ["quick_service_host_paths() {", "quick_service_removable_data_paths() {", "/opt/filebrowser/db", "/opt/dufs/data"]) {
    expect(pathInventory).toContain(item);
  }
  expect(script.split("\n").map(line => line.trim()).join("\n")).toContain([
    "init_instance_state", "install_packages",
    'if [[ ${SKIP_BUILD} == 1 && ${render_only} == 0 ]]; then',
    'verify_prebuilt "${SOURCE_DIR}" "$(resolve_node_tool node)"', "fi",
    "install_docker", "prepare_app_user", "add_app_user_to_docker_group", "prepare_quick_service_storage",
  ].join("\n"));
});

describeOrSkip("deploy/install.sh", () => {
  it("maps executable probes correctly and preserves the built dependency tree", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const script = await readFile(path.join(repoRoot, "deploy/install.sh"), "utf8");

    expect(script).toContain('"update-ca-certificates:ca-certificates"');
    expect(script).toContain('"gpg:gnupg"');
    expect(script).toContain('"ssh:openssh-client"');
    expect(script).toContain('"make:build-essential"');
    expect(script).not.toContain('"openssh-client:ssh"');
    expect(script).not.toContain('"build-essential:make"');
    const release = await readFile(path.join(repoRoot, "deploy/lib/release-paths.sh"), "utf8");
    const upgrade = await readFile(path.join(repoRoot, "deploy/upgrade.sh"), "utf8");
    expect(release.match(/^\s*as_release_builder npm ci --include=dev\s*$/gm)).toHaveLength(1);
    for (const driver of [script, upgrade]) {
      expect(driver).toContain('build_release "${stage_dir}"');
      expect(driver + release).not.toContain("npm ci --omit=dev");
      expect(driver + release).not.toContain("npm prune --omit=dev");
    }
    expect(script).not.toContain("PERSISTED_ENV_FILE");
    expect(script).toContain('source "${QUICK_SERVICE_PATHS_LIB}"');
    expect(script).toContain('/usr/bin/node /usr/local/bin/node /bin/node /opt/node/bin/node');
    expect(script).toContain('Node.js ${node_major} already installed at ${node_path}');
  });

  it("removes only the exact obsolete in-process worker drop-in", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const script = await readFile(path.join(repoRoot, "deploy/install.sh"), "utf8");
    const render = await readFile(path.join(repoRoot, "deploy/lib/render-host.sh"), "utf8");

    expect(render).toContain("10-workers.conf");
    expect(render).toContain("Environment=VCONTROLHUB_WORKERS_DISABLED=true");
    expect(render).toContain("leave operator-owned drop-ins untouched");
    expect(script).toContain("Installation failed: Next.js service started but /login never became ready.");
  });

  it("checks PostgreSQL idempotently and rejects unsafe explicit identifiers", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const script = await readFile(path.join(repoRoot, "deploy/install.sh"), "utf8");

    expect(script).toContain('PG_DB_NAME must be a safe unquoted PostgreSQL identifier');
    expect(script).toContain('PG_DB_USER must be a safe unquoted PostgreSQL identifier');
    expect(script).toContain("SELECT oid FROM pg_database WHERE datname=");
    expect(script).not.toContain("psql -lqtAc");
    expect(script).toContain('createdb --owner="${PG_DB_USER}" "${PG_DB_NAME}"');
    expect(script).toContain('PGHOST=/var/run/postgresql PGPORT=5432 PGDATABASE=postgres');
  });

  it("allows the root postinstall hook to run in a production-only dependency tree", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const patchScript = await readFile(path.join(repoRoot, "scripts/patch-minimatch-legacy.mjs"), "utf8");

    expect(patchScript).toContain('error.code === "MODULE_NOT_FOUND"');
    expect(patchScript).toContain("production dependencies only");
    expect(patchScript).toContain("compatibility patch skipped");
  });

  it("derives PostgreSQL default identifiers safely from dashed app slugs", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const script = await readFile(path.join(repoRoot, "deploy/install.sh"), "utf8");

    expect(script).toContain("pg_identifier_from_slug() {");
    expect(script).toContain("PG_DB_NAME=\"${PG_DB_NAME:-$(pg_identifier_from_slug \"${APP_SLUG}\")}\"");
    expect(script).toContain("PG_DB_USER=\"${PG_DB_USER:-$(pg_identifier_from_slug \"${APP_SLUG}\")}\"");
    expect(script).toContain("sed -E 's/[^a-z0-9_]+/_/g; s/^_+//; s/_+$//'");
    expect(script).toContain('[0-9]*) ident="app_${ident}" ;;');
  });

  it("syncs generated env identity and database settings with installer overrides", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    const fakeRoot = path.join(appDir, "fake-root");
    const binDir = path.join(appDir, "bin");
    await Promise.all([
      mkdir(binDir, { recursive: true }),
      mkdir(path.join(fakeRoot, "etc/systemd/system"), { recursive: true }),
      mkdir(path.join(appDir, "deploy/systemd"), { recursive: true }),
    ]);
    await writeFile(
      path.join(appDir, "deploy/env.production.example"),
      [
        'APP_SLUG="whrkhldsb"',
        'PG_DB_NAME="whrkhldsb"',
        'PG_DB_USER="whrkhldsb"',
        'NEXT_PORT="3000"',
        'SSH_WS_PORT="3001"',
        'DATABASE_URL="postgresql://smoke_console:smoke_pw@127.0.0.1:5432/smoke_console"',
        'AUTH_SESSION_SECRET="REPLACE_WITH_AUTH_SESSION_SECRET"',
        'ADMIN_INITIAL_PASSWORD="REPLACE_WITH_ADMIN_INITIAL_PASSWORD"',
        'SSH_WS_SECRET="REPLACE_WITH_SSH_WS_SECRET"',
        'STORAGE_DIRECT_ACCESS_SECRET="REPLACE_WITH_STORAGE_DIRECT_ACCESS_SECRET"',
        'ARIA2_RPC_SECRET="REPLACE_WITH_ARIA2_RPC_SECRET"',
        'ENCRYPTION_KEY="REPLACE_WITH_ENCRYPTION_KEY"',
        'SSH_WS_ALLOWED_ORIGINS="REPLACE_WITH_ORIGINS"',
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(appDir, "deploy/systemd/vcontrolhub-next.service.example"),
      "[Unit]\nDescription=test next\n[Service]\nWorkingDirectory={{APP_DIR}}\nEnvironmentFile={{ENV_FILE}}\nUser={{APP_USER}}\nGroup={{APP_USER}}\nExecStart=/bin/true\n",
    );
    await writeFile(
      path.join(appDir, "deploy/systemd/vcontrolhub-worker.service.example"),
      "[Unit]\nDescription=test worker\n[Service]\nWorkingDirectory={{APP_DIR}}\nEnvironmentFile={{ENV_FILE}}\nUser={{APP_USER}}\nGroup={{APP_USER}}\nExecStart=/bin/true\n",
    );
    await writeFile(
      path.join(appDir, "deploy/systemd/vcontrolhub-ssh-ws.service.example"),
      "[Unit]\nDescription=test ws\n[Service]\nWorkingDirectory={{APP_DIR}}\nEnvironmentFile={{ENV_FILE}}\nUser={{APP_USER}}\nGroup={{APP_USER}}\nExecStart=/bin/true\n",
    );
    await writeFile(
      path.join(appDir, "deploy/apache-next-proxy.example.conf"),
      "[VirtualHost *:80]\nServerName {{SERVER_NAME}}\nProxyPass / http://{{NEXT_HOST}}:{{NEXT_PORT}}/\nProxyPassReverse / http://{{NEXT_HOST}}:{{NEXT_PORT}}/\n",
    );
    for (const command of [
      "id",
      "useradd",
      "apt-get",
      "curl",
      "gpg",
      "chown",
      "install",
      "rsync",
      "git",
      "sleep",
      "systemd-analyze",
      "systemctl",
      "systemctl",
      "node",
      "npm",
      "npx",
      "openssl",
      "ip",
      "apache2",
      "apachectl",
      "a2enmod",
      "a2dissite",
      "a2ensite",
      "apache2ctl",
    ]) {
      let body = "#!/usr/bin/env bash\nexit 0\n";
      if (command === "id")
        body =
          '#!/usr/bin/env bash\nif [ "$1" = "-u" ]; then printf \'0\\n\'; else exit 0; fi\n';
      if (command === "node")
        body =
          "#!/usr/bin/env bash\nif [ \"$1\" = \"-p\" ]; then printf '22\\n'; else printf 'node\\n'; fi\n";
      if (command === "openssl")
        body =
          "#!/usr/bin/env bash\nprintf '0123456789abcdef0123456789abcdef0123456789abcdef'\n";
      await writeFile(path.join(binDir, command), body);
      await chmod(path.join(binDir, command), 0o755);
    }

    try {
      const result = await runScript(path.join(repoRoot, "deploy/install.sh"), {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${binDir}:/usr/bin:/bin`,
          APP_NAME: "smoke-console",
          APP_SLUG: "smoke-console",
          SERVICE_PREFIX: "smoke-console",
          DOMAIN: "smoke.example.test",
          APP_DIR: appDir,
          ENV_FILE: envFile,
          SOURCE_DIR: repoRoot,
          DESTDIR: fakeRoot,
          SKIP_PACKAGES: "1",
          SKIP_RESTART: "1",
          INSTALL_SYSTEMD_UNITS: "1",
          SKIP_BUILD: "1",
          SKIP_DB_SETUP: "1",
          SKIP_CADDY: "1",
          PG_DB_NAME: "smoke_console",
          PG_DB_USER: "smoke_console",
          NEXT_PORT: "3100",
          SSH_WS_PORT: "3101",
          DATABASE_URL: "",
        },
        timeoutMs: 20000,
      });

      expect(result.code, result.stdout + result.stderr).toBe(0);
      const envContent = await readFile(envFile, "utf8");
      expect(envContent).toContain('APP_SLUG="smoke-console"');
      expect(envContent).toContain('PG_DB_NAME="smoke_console"');
      expect(envContent).toContain('PG_DB_USER="smoke_console"');
      expect(envContent).toMatch(
        /^DATABASE_URL="postgresql:\/\/smoke_console:.+@127\.0\.0\.1:5432\/smoke_console"$/m,
      );
      expect(envContent).toContain('STORAGE_ROOT="/var/lib/smoke-console/storage"');
      expect(envContent).toContain('BACKUP_DIR="/var/backups/smoke-console"');
      expect(envContent).toContain('ARIA2_RPC_DIR="/var/lib/smoke-console/aria2"');
      expect(envContent).not.toContain('${APP_SLUG:-');
      expect(envContent).toContain('NEXT_PORT="3100"');
      expect(envContent).toContain('HOSTNAME="127.0.0.1"');
      expect(envContent).toContain('PORT="3100"');
      expect(envContent).toContain('SSH_WS_PORT="3101"');
      expect(envContent).toContain(
        'SSH_WS_ALLOWED_ORIGINS="https://smoke.example.test,http://smoke.example.test"',
      );
      expect(envContent).not.toContain("whrkhldsb.qzz.io");
      expect(envContent).toContain(
        'ARIA2_RPC_SECRET="0123456789abcdef0123456789abcdef0123456789abcdef"',
      );
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  }, 30000);

  it("writes systemd units with detected npm, npx, and node PATH for non-standard Node installs", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    const fakeRoot = path.join(appDir, "fake-root");
    const binDir = path.join(appDir, "bin");
    const customNodeDir = path.join(appDir, "custom-node");
    const logFile = path.join(appDir, "calls.log");
    await writeValidEnv(envFile);
    await Promise.all([
      mkdir(binDir, { recursive: true }),
      mkdir(customNodeDir, { recursive: true }),
      mkdir(path.join(fakeRoot, "etc/systemd/system"), { recursive: true }),
      mkdir(path.join(fakeRoot, "etc/caddy"), { recursive: true }),
      mkdir(path.join(fakeRoot, "etc/apache2/sites-available"), { recursive: true }),
      mkdir(path.join(fakeRoot, "etc/apache2/sites-enabled"), { recursive: true }),
    ]);

    await writeFile(
      path.join(customNodeDir, "node"),
      "#!/usr/bin/env bash\nif [ \"$1\" = \"-p\" ]; then printf '22\\n'; else printf 'node\\n'; fi\n",
    );
    await writeFile(
      path.join(customNodeDir, "npm"),
      `#!/usr/bin/env bash\nprintf 'npm %s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
    );
    await writeFile(
      path.join(customNodeDir, "npx"),
      `#!/usr/bin/env bash\nprintf 'npx %s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
    );

    await writeFile(
      path.join(binDir, "id"),
      '#!/usr/bin/env bash\nif [ "$1" = "-u" ]; then printf \'0\\n\'; else exit 1; fi\n',
    );
    await writeFile(
      path.join(binDir, "useradd"),
      `#!/usr/bin/env bash\nprintf 'useradd %s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
    );
    await writeFile(
      path.join(binDir, "apt-get"),
      `#!/usr/bin/env bash\nprintf 'apt-get %s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
    );
    await writeFile(path.join(binDir, "curl"), "#!/usr/bin/env bash\nexit 0\n");
    await writeFile(
      path.join(binDir, "gpg"),
      "#!/usr/bin/env bash\ncat >/dev/null\n",
    );
    await writeFile(
      path.join(binDir, "chown"),
      `#!/usr/bin/env bash\nprintf 'chown %s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
    );
    await writeFile(
      path.join(binDir, "systemctl"),
      `#!/usr/bin/env bash\nprintf 'systemctl %s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
    );
    await writeFile(
      path.join(binDir, "sed"),
      '#!/usr/bin/env bash\n/bin/sed "$@"',
    );
    await writeFile(
      path.join(binDir, "install"),
      '#!/usr/bin/env bash\n/bin/install "$@"',
    );
    await writeFile(
      path.join(binDir, "caddy"),
      "#!/usr/bin/env bash\nexit 0\n",
    );
    for (const command of [
      "apache2",
      "apachectl",
      "a2enmod",
      "a2dissite",
      "a2ensite",
      "apache2ctl",
      "ip",
    ]) {
      await writeFile(path.join(binDir, command), "#!/usr/bin/env bash\nexit 0\n");
    }
    await writeFile(
      path.join(binDir, "rsync"),
      `#!/usr/bin/env bash\nsrc=""\ndest=""\nexcludes=()\nwhile [ "$#" -gt 0 ]; do\n  case "$1" in\n    --exclude) shift; pattern="$1"; excludes+=("--exclude=./\${pattern#/}") ;;\n    -*) ;;\n    *) src="$dest"; dest="$1" ;;\n  esac\n  shift\ndone\nmkdir -p "$dest"\n(cd "$src" && tar "\${excludes[@]}" -cf - .) | (cd "$dest" && tar -xf -)\n`,
    );
    await writeFile(path.join(binDir, "git"), "#!/usr/bin/env bash\nexit 0\n");
    await writeFile(
      path.join(binDir, "sleep"),
      "#!/usr/bin/env bash\nexit 0\n",
    );
    for (const command of ["node", "npm", "npx"])
      await chmod(path.join(customNodeDir, command), 0o755);
    for (const command of [
      "id",
      "useradd",
      "apt-get",
      "curl",
      "gpg",
      "chown",
      "systemctl",
      "sed",
      "install",
      "caddy",
      "apache2",
      "apachectl",
      "a2enmod",
      "a2dissite",
      "a2ensite",
      "apache2ctl",
      "ip",
      "rsync",
      "git",
      "sleep",
    ]) {
      await chmod(path.join(binDir, command), 0o755);
    }

    try {
      const result = await runScript(path.join(repoRoot, "deploy/install.sh"), {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${binDir}:${customNodeDir}:/usr/bin:/bin`,
          APP_DIR: appDir,
          ENV_FILE: envFile,
          RUNTIME_ENV_FILE: path.join(appDir, ".env.runtime"),
          SOURCE_DIR: repoRoot,
          APP_NAME: "custom-console",
          APP_USER: "portable-app",
          DOMAIN: "portable.example.test",
          SERVICE_PREFIX: "customsvc",
          SITE_NAME: "自定义控制台",
          DESTDIR: fakeRoot,
          SKIP_PACKAGES: "1",
          SKIP_RESTART: "1",
          INSTALL_SYSTEMD_UNITS: "1",
          SKIP_BUILD: "1",
          SKIP_DB_SETUP: "1",
          SKIP_CADDY: "1",
        },
      });

      expect(result.code).toBe(0);
      const nextUnitPath = path.join(
        fakeRoot,
        "etc/systemd/system/customsvc-next.service",
      );
      const wsUnitPath = path.join(
        fakeRoot,
        "etc/systemd/system/customsvc-ssh-ws.service",
      );
      const nextUnit = await readFile(nextUnitPath, "utf8");
      const wsUnit = await readFile(wsUnitPath, "utf8");
      expect(nextUnit).toContain(`Environment=PATH=${customNodeDir}`);
      expect(nextUnit).toContain(
        `ExecStart=${path.join(customNodeDir, "node")} ${appDir}/dist/server.js`,
      );
      expect(nextUnit).toContain(
        "Description=自定义控制台 Next.js application",
      );
      expect(wsUnit).toContain(`Environment=PATH=${customNodeDir}`);
      expect(wsUnit).toContain(
        `ExecStart=${path.join(customNodeDir, "node")} ${appDir}/dist/ssh-ws-proxy.js`,
      );
      expect(nextUnit).toContain(
        `EnvironmentFile=${path.join(appDir, ".env.runtime")}`,
      );
      expect(wsUnit).toContain(
        `EnvironmentFile=${path.join(appDir, ".env.runtime")}`,
      );
      expect(wsUnit).toContain("Environment=SSH_WS_PORT=3001");
      const runtimeEnv = await readFile(
        path.join(appDir, ".env.runtime"),
        "utf8",
      );
      expect(runtimeEnv).not.toMatch(/^(PORT|NEXT_PORT|SSH_WS_PORT)=/m);
      expect(runtimeEnv).toContain("DATABASE_URL=");
      expect(result.stdout + result.stderr).not.toContain(
        "portable_initial_value",
      );
      expect(result.stdout + result.stderr).not.toContain(
        "vcontrolhub-next.service",
      );
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  }, 15000);

  it.each([
    ["0", "Refusing to install live systemd units from temporary APP_DIR"],
    ["1", "SKIP_SYSTEMD=1 is only allowed together with DESTDIR"],
  ])("rejects invalid install scope (SKIP_SYSTEMD=%s) before host preparation", async (skipSystemd, message) => {
    const repoRoot = path.resolve(__dirname, "../..");
    const appDir = await makeAppDir();
    const binDir = path.join(appDir, "bin");
    const marker = path.join(appDir, "host-command-called");
    try {
      await mkdir(binDir);
      await writeFile(path.join(binDir, "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 });
      for (const cmd of ["apt-get", "useradd", "mkdir", "chown", "install", "systemctl", "git", "rsync", "psql", "curl"]) {
        await writeFile(path.join(binDir, cmd), '#!/bin/sh\necho "$0" >> "$HOST_COMMAND_LOG"\nexit 91\n', { mode: 0o755 });
      }
      const result = await runScript(path.join(repoRoot, "deploy/install.sh"), {
        cwd: repoRoot,
        env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin`, DESTDIR: "", APP_DIR: appDir, SKIP_SYSTEMD: skipSystemd, HOST_COMMAND_LOG: marker },
      });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(message);
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });

  it("refuses DESTDIR unless restarts and explicit unit rendering are enabled so tests cannot overwrite live units", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    const fakeRoot = path.join(appDir, "fakeroot");
    const binDir = await mkdtemp(path.join(tmpdir(), "whrkhldsb-bin-"));

    await Promise.all([
      mkdir(path.join(appDir, "deploy/systemd"), { recursive: true }),
      mkdir(path.join(appDir, "node_modules"), { recursive: true }),
      mkdir(path.join(fakeRoot, "etc/systemd/system"), { recursive: true }),
    ]);
    await writeFile(
      envFile,
      "PG_DB_PASSWORD=12345678901234567890123456789012\nDATABASE_URL=postgresql://u:pass@localhost:5432/db\nAUTH_SESSION_SECRET=12345678901234567890123456789012\nSSH_WS_SECRET=12345678901234567890123456789012\nSTORAGE_DIRECT_ACCESS_SECRET=12345678901234567890123456789012\nSSH_WS_ALLOWED_ORIGINS=http://localhost\nENCRYPTION_KEY=12345678901234567890123456789012\nADMIN_INITIAL_PASSWORD=12345678901234567890123456789012\n",
    );
    await writeFile(
      path.join(appDir, "deploy/systemd/vcontrolhub-next.service.example"),
      "[Unit]\nDescription=test next\n[Service]\nWorkingDirectory={{APP_DIR}}\nEnvironmentFile={{ENV_FILE}}\nUser={{APP_USER}}\nGroup={{APP_USER}}\nExecStart=/bin/true\n",
    );
    await writeFile(
      path.join(appDir, "deploy/systemd/vcontrolhub-worker.service.example"),
      "[Unit]\nDescription=test worker\n[Service]\nWorkingDirectory={{APP_DIR}}\nEnvironmentFile={{ENV_FILE}}\nUser={{APP_USER}}\nGroup={{APP_USER}}\nExecStart=/bin/true\n",
    );
    await writeFile(
      path.join(appDir, "deploy/systemd/vcontrolhub-ssh-ws.service.example"),
      "[Unit]\nDescription=test ws\n[Service]\nWorkingDirectory={{APP_DIR}}\nEnvironmentFile={{ENV_FILE}}\nUser={{APP_USER}}\nGroup={{APP_USER}}\nExecStart=/bin/true\n",
    );
    await writeFile(
      path.join(appDir, "deploy/apache-next-proxy.example.conf"),
      "[VirtualHost *:80]\nServerName {{SERVER_NAME}}\nProxyPass / http://{{NEXT_HOST}}:{{NEXT_PORT}}/\nProxyPassReverse / http://{{NEXT_HOST}}:{{NEXT_PORT}}/\n",
    );
    for (const command of [
      "id",
      "useradd",
      "apt-get",
      "curl",
      "gpg",
      "chown",
      "install",
      "rsync",
      "git",
      "sleep",
      "systemd-analyze",
      "systemctl",
      "node",
      "npm",
      "npx",
    ]) {
      let body = "#!/usr/bin/env bash\nexit 0\n";
      if (command === "id")
        body =
          '#!/usr/bin/env bash\nif [ "$1" = "-u" ]; then printf \'0\\n\'; else exit 0; fi\n';
      await writeFile(path.join(binDir, command), body);
      await chmod(path.join(binDir, command), 0o755);
    }

    try {
      const withoutSkipRestart = await runScript(
        path.join(repoRoot, "deploy/install.sh"),
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            PATH: `${binDir}:/usr/bin:/bin`,
            APP_DIR: appDir,
            ENV_FILE: envFile,
            SOURCE_DIR: repoRoot,
            DESTDIR: fakeRoot,
            SKIP_PACKAGES: "1",
            SKIP_BUILD: "1",
            SKIP_DB_SETUP: "1",
            SKIP_CADDY: "1",
          },
        },
      );

      expect(withoutSkipRestart.code).not.toBe(0);
      expect(withoutSkipRestart.stderr + withoutSkipRestart.stdout).toContain(
        "DESTDIR",
      );
      expect(withoutSkipRestart.stderr + withoutSkipRestart.stdout).toContain(
        "SKIP_RESTART=1",
      );

      const withoutExplicitUnitRender = await runScript(
        path.join(repoRoot, "deploy/install.sh"),
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            PATH: `${binDir}:/usr/bin:/bin`,
            APP_DIR: appDir,
            ENV_FILE: envFile,
            SOURCE_DIR: repoRoot,
            DESTDIR: fakeRoot,
            SKIP_PACKAGES: "1",
            SKIP_RESTART: "1",
            SKIP_BUILD: "1",
            SKIP_DB_SETUP: "1",
            SKIP_CADDY: "1",
          },
        },
      );

      expect(withoutExplicitUnitRender.code).not.toBe(0);
      expect(
        withoutExplicitUnitRender.stderr + withoutExplicitUnitRender.stdout,
      ).toContain("INSTALL_SYSTEMD_UNITS=1");
    } finally {
      await rm(appDir, { force: true, recursive: true });
      await rm(binDir, { force: true, recursive: true });
    }
  });

  it("waits for app readiness before switching the proxy and starts inactive Caddy", async () => {
    const script = await readFile(
      path.resolve(__dirname, "../install.sh"),
      "utf8",
    );
    expect(script).toContain("systemctl is-active --quiet caddy");
    expect(script).toContain("systemctl restart caddy");
    expect(script).toMatch(/\n\s*restart_services\s+install_proxy\s/);
  });

  it("uses Apache instead of installing/restarting Caddy for IP-only installs", async () => {
    const script = await readFile(
      path.resolve(__dirname, "../install.sh"),
      "utf8",
    );
    expect(script).toContain(
      'elif [ -z "${DOMAIN}" ]; then\n    log " ○ Caddy: skipped (DOMAIN is empty); Apache IP/direct reverse proxy will be used"',
    );
    expect(script).toContain(
      'if [ "${SKIP_CADDY}" != "1" ] && [ -n "${DOMAIN}" ]; then',
    );
    expect(script).toContain(
      'if [ "${SKIP_CADDY}" = "1" ] || [ -z "${DOMAIN}" ]; then\n    systemctl restart apache2',
    );
  });

  it("fails clearly instead of silently installing reverse proxies when packages are skipped", async () => {
    const script = await readFile(
      path.resolve(__dirname, "../install.sh"),
      "utf8",
    );
    expect(script).toContain(
      'Caddy is required for DOMAIN=${DOMAIN}, but SKIP_PACKAGES=1 and caddy is not installed',
    );
    expect(script).toContain(
      'Apache is required for IP-only/SKIP_CADDY installs, but SKIP_PACKAGES=1 and apache2 is not installed',
    );
  });

  it("keeps DESTDIR installs isolated from host service managers", async () => {
    const script = await readFile(
      path.resolve(__dirname, "../install.sh"),
      "utf8",
    );
    const render = await readFile(path.resolve(__dirname, "../lib/render-host.sh"), "utf8");
    expect(render).toContain(
      "Rendered systemd units under ${DESTDIR}; skipping host systemctl daemon-reload/enable",
    );
    expect(script).toContain(
      "Rendered Apache config under ${DESTDIR}; skipping host apache enable/configtest",
    );
    expect(script).toContain(
      "Rendered Caddy config under ${DESTDIR}; skipping host caddy enable/port-owner changes",
    );
  });

  it("keeps generated environment templates complete for runtime features", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const envExample = await readFile(path.join(repoRoot, ".env.example"), "utf8");
    const installer = await readFile(path.join(repoRoot, "deploy/install.sh"), "utf8");

    expect(envExample).toContain('ARIA2_RPC_SECRET="REPLACE_WITH_RANDOM_ARIA2_RPC_SECRET"');
    expect(envExample).toContain('ARIA2_RPC_DIR="/var/lib/${APP_SLUG:-vcontrolhub}/aria2"');
    expect(installer).toContain('set_env_var HOSTNAME "${NEXT_HOST}"');
  });

  it("uses explicit zero-status returns for skipped Apache setup under set -e", async () => {
    const script = await readFile(
      path.resolve(__dirname, "../install.sh"),
      "utf8",
    );
    expect(script).toContain(
      'if [ "${SKIP_CADDY}" != "1" ] && [ -n "${DOMAIN}" ]; then\n  return 0\n fi',
    );
  });

  it("uses a real URL-encoded PostgreSQL password in DATABASE_URL instead of a redacted placeholder", async () => {
    const script = await readFile(
      path.resolve(__dirname, "../install.sh"),
      "utf8",
    );
    expect(script).toContain('encoded_pw="$(urlencode "${PG_DB_PASSWORD}")"');
    const generatedUrlLine = script
      .split("\n")
      .find((line) => line.includes("generated_url="));
    expect(generatedUrlLine).toContain("${encoded_pw}");
    expect(generatedUrlLine).not.toContain(":***@");
  });

  it("uses configured service ports in post-deploy smoke tests", async () => {
    const script = await readFile(
      path.resolve(__dirname, "../smoke-test.sh"),
      "utf8",
    );
    expect(script).toContain('if [ -z "${ENV_FILE}" ]; then');
    expect(script).toContain('ENV_FILE="${SMOKE_APP_DIR}/.env.local"');
    expect(script).toContain('load_install_settings "${ENV_FILE}"');
    expect(script).toContain('NEXT_PORT="${NEXT_PORT:-3000}"');
    expect(script).toContain('SSH_WS_PORT="${SSH_WS_PORT:-3001}"');
    expect(script).toContain('has_listener "$NEXT_HOST" "$NEXT_PORT"');
    expect(script).toContain('has_listener "$SSH_WS_HOST" "$SSH_WS_PORT"');
    expect(script).toContain('http_status "$NEXT_LOGIN_URL" 200');
    expect(script).not.toContain("127.0.0.1:3000");
    expect(script).not.toContain("127.0.0.1:3001");
    expect(script).not.toContain("localhost:3000/login");
  });

  it("labels reverse proxy smoke checks according to the active proxy service", async () => {
    const script = await readFile(
      path.resolve(__dirname, "../smoke-test.sh"),
      "utf8",
    );
    expect(script).toContain('PROXY_SERVICE="caddy"');
    expect(script).toContain('PROXY_LABEL="Caddy"');
    expect(script).toContain('PROXY_PUBLIC_URL="https://${TARGET}"');
    expect(script).toContain('PROXY_PUBLIC_URL="http://${TARGET}"');
    expect(script).toContain('check "${PROXY_LABEL} on *:80"');
    expect(script).toContain('check "Login page (via ${PROXY_LABEL})"');
    expect(script).toContain("grep -i X-Content-Type-Options");
    expect(script).not.toContain("Apache on *:80");
    expect(script).not.toContain("Login page (via Apache)");
  });

  it("supports scoped post-deploy smoke tests for systemd-only and HTTP-only deployments", async () => {
    const script = await readFile(
      path.resolve(__dirname, "../smoke-test.sh"),
      "utf8",
    );
    const makefile = await readFile(path.resolve(__dirname, "../../Makefile"), "utf8");

    expect(script).toContain("SMOKE_SCOPE=\"${SMOKE_SCOPE:-full}\"");
    expect(script).toContain("full|systemd|http");
    expect(script).toContain("run_systemd_checks()");
    expect(script).toContain("run_http_checks()");
    expect(script).toContain("wait_for_systemd_readiness");
    expect(script).toContain("wait_for_public_readiness");
    expect(script).toContain("PostgreSQL service not installed locally; assuming external database");
    expect(script).toContain("SMOKE_PUBLIC_URL=\"${SMOKE_PUBLIC_URL:-}\"");
    expect(script).toContain("Explicit SMOKE_PUBLIC_URL set; skipping local reverse-proxy service check");
    expect(script).toContain("Scope: ${SMOKE_SCOPE}");
    expect(makefile).toContain("smoke-systemd:");
    expect(makefile).toContain("SMOKE_SCOPE=systemd deploy/smoke-test.sh");
    expect(makefile).toContain("smoke-http:");
    expect(makefile).toContain("SMOKE_SCOPE=http SMOKE_PUBLIC_URL=\"$(SMOKE_PUBLIC_URL)\"");
  });

  it("keeps fresh-install migrations aligned with mapped Prisma tables used by runtime pages", async () => {
    const migration = await readFile(
      path.resolve(
        __dirname,
        "../../prisma/migrations/20260526143000_align_fresh_install_schema/migration.sql",
      ),
      "utf8",
    );

    expect(migration).toContain(
      'ALTER TABLE IF EXISTS "Server" RENAME TO "servers"',
    );
    expect(migration).toContain(
      'ALTER TABLE IF EXISTS "DownloadTask" RENAME TO "download_tasks"',
    );
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS "quick_services"');
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS "image_uploads"');
    expect(migration).toContain(
      'CREATE TABLE IF NOT EXISTS "ai_hosted_actions"',
    );
    expect(migration).toContain(
      'CREATE TABLE IF NOT EXISTS "server_file_proxies"',
    );
    expect(migration).toContain(
      '"hostingEnabled" BOOLEAN NOT NULL DEFAULT false',
    );
    expect(migration).toContain('"toolCalls" TEXT NOT NULL DEFAULT');
    expect(migration).toContain(
      'ALTER TABLE IF EXISTS "app_sources" RENAME COLUMN "displayName" TO "display_name"',
    );
    expect(migration).toContain(
      'ALTER TABLE IF EXISTS "app_source_apps" RENAME COLUMN "sourceId" TO "source_id"',
    );
  });

  it("can print saved first-install credentials without running the installer", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    await writeFile(
      envFile,
      [
        'ADMIN_INITIAL_PASSWORD="admin-first-pass"',
        'PG_DB_PASSWORD="pg-first-pass"',
        'DATABASE_URL="postgresql://whrkhldsb:pg-first-pass@127.0.0.1:5432/whrkhldsb"',
      ].join("\n"),
    );

    try {
      const result = await runScript(path.join(repoRoot, "deploy/install.sh"), {
        cwd: repoRoot,
        env: {
          ...process.env,
          APP_DIR: appDir,
          ENV_FILE: envFile,
        },
        args: ["--show-credentials"],
      });

      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("Admin username: admin");
      expect(result.stdout).toContain(
        "Admin initial password: admin-first-pass",
      );
      expect(result.stdout).toContain("PostgreSQL password: pg-first-pass");
      expect(result.stdout).toContain(
        "DATABASE_URL: postgresql://whrkhldsb:pg-first-pass@127.0.0.1:5432/whrkhldsb",
      );
      expect(result.stdout + result.stderr).not.toContain(
        "Installing dependencies",
      );
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  });

  it("removes deprecated browser-exposed SSH WebSocket secrets from generated env files", async () => {
    const script = await readFile(
      path.resolve(__dirname, "../install.sh"),
      "utf8",
    );
    expect(script).toContain("remove_env_var NEXT_PUBLIC_SSH_WS_SECRET");
    expect(script).toContain("browser-exposed SSH secrets are not allowed");
    expect(script).not.toContain(
      "Synced NEXT_PUBLIC_SSH_WS_SECRET with SSH_WS_SECRET",
    );
  });

  it("rejects systemd deployments under /root or /home because ProtectHome=true hides them", async () => {
    const script = await readFile(
      path.resolve(__dirname, "../install.sh"),
      "utf8",
    );
    expect(script).toContain("/root|/root/*|/home|/home/*|/run/user|/run/user/*");
    expect(script).toContain("ProtectHome=true");
  });
});

describeOrSkip("deploy/uninstall.sh", () => {
  it("always removes application data while protecting unrelated host resources", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const script = await readFile(path.join(repoRoot, "deploy/uninstall.sh"), "utf8");

    expect(script).not.toContain("--purge-data");
    expect(script).toContain("--dry-run");
    expect(script).toContain("--yes");
    expect(script).toContain('com.vcontrolhub.instance=');
    expect(script).not.toContain("qs-*");
    expect(script).not.toContain("quick_service_removable_data_paths");
    expect(script).toContain("Complete uninstall verified");
    expect(script).toContain("# Managed by VControlHub installer:");
    expect(script).toContain("Refusing unsafe APP_DIR");
    expect(script).toContain("Preserving unverified or shared data directory");
    expect(script).not.toContain('units+=("vcontrolhub-direct.service")');
    expect(script).not.toContain("apt-get remove");
    expect(script).not.toContain("rm -rf");
  });
});

describeOrSkip("compressed archive deployment entrypoints", () => {
  it("includes a root one-click installer, bootstrap installer, and archive packaging script", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const rootInstaller = path.join(repoRoot, "install.sh");
    const bootstrapInstaller = path.join(repoRoot, "deploy/bootstrap.sh");
    const archiveScript = path.join(repoRoot, "deploy/package.sh");

    await expect(access(rootInstaller)).resolves.toBeUndefined();
    await expect(access(bootstrapInstaller)).resolves.toBeUndefined();
    await expect(access(archiveScript)).resolves.toBeUndefined();

    for (const script of [rootInstaller, bootstrapInstaller, archiveScript]) {
      const result = await runScript(script, {
        cwd: repoRoot,
        env: { ...process.env, CHECK_SYNTAX_ONLY: "1" },
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
    }

    const installer = await readFile(rootInstaller, "utf8");
    const bootstrap = await readFile(bootstrapInstaller, "utf8");
    const packager = await readFile(archiveScript, "utf8");
    const archiveAttributes = await readFile(path.join(repoRoot, ".gitattributes"), "utf8");
    expect(installer).toContain("SOURCE_DIR");
    expect(installer).toContain("deploy/install.sh");
    expect(bootstrap).toContain(
      'REPO_URL="${REPO_URL:-https://github.com/whrkhldsb-star/VControlHub.git}"',
    );
    expect(bootstrap).toContain("prompt_with_default");
    expect(bootstrap).toContain("VCONTROLHUB_ASSUME_DEFAULTS");
    expect(bootstrap).toContain("VControlHub lifecycle menu");
    expect(bootstrap).toContain("Install / reinstall");
    expect(bootstrap).toContain("Completely uninstall");
    expect(bootstrap).toContain("VCONTROLHUB_ACTION");
    expect(bootstrap).toContain("VCONTROLHUB_UNINSTALL_CONFIRM");
    expect(bootstrap).toContain("deploy/upgrade.sh");
    expect(bootstrap).toContain("deploy/uninstall.sh");
    expect(bootstrap).toContain("deploy/check.sh");
    expect(bootstrap).toContain("Domain / public hostname");
    expect(bootstrap).toContain("Next.js service port");
    expect(bootstrap).toContain("SSH WebSocket service port");
    expect(bootstrap).toContain("Install directory");
    expect(bootstrap).toContain("git clone");
    expect(bootstrap).toMatch(/checkout_repo\(\) \{\s+verify_installed_drivers/);
    expect(bootstrap).not.toContain("safe.directory=");
    expect(bootstrap).toContain("deploy/install.sh");

    const deployInstaller = await readFile(path.join(repoRoot, "deploy/install.sh"), "utf8");
    const upgrader = await readFile(path.join(repoRoot, "deploy/upgrade.sh"), "utf8");
    expect(deployInstaller).toContain('set_env_var DOMAIN "${DOMAIN}"');
    expect(upgrader).toContain('public_origin="${SSH_WS_ALLOWED_ORIGINS:-}"');
    expect(upgrader).toContain('/etc/caddy/Caddyfile');
    expect(upgrader).toContain('# Managed by VControlHub installer:');
    expect(upgrader).toContain('export DOMAIN');
    expect(packager).toContain("git archive");
    expect(packager).toContain("APP_VERSION");
    expect(packager).toContain("${APP_SLUG}-v${APP_VERSION}");
    expect(packager).not.toContain("--exclude");
    for (const runtimeDir of ["backups", "downloads", "logs", "storage", "tmp", "uploads"]) {
      expect(archiveAttributes).toContain(`/${runtimeDir}/ export-ignore`);
      expect(archiveAttributes).not.toMatch(new RegExp(`^${runtimeDir}/ export-ignore$`, "m"));
    }
  });

  it("lets release archives use a custom portable app slug and package root", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const outputDir = await mkdtemp(path.join(tmpdir(), "portable-release-"));
    const archiveScript = path.join(repoRoot, "deploy/package.sh");

    try {
      const result = await runScript(archiveScript, {
        cwd: repoRoot,
        env: {
          ...process.env,
          APP_NAME: "我的 控制台",
          APP_SLUG: "my-console",
          PACKAGE_ROOT_NAME: "my-console-bundle",
          OUTPUT_DIR: outputDir,
          APP_VERSION: "9.8.7",
        },
      });

      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(
        path.join(outputDir, "my-console-v9.8.7.tar.gz"),
      );

      const listing = await new Promise<{
        code: number | null;
        stdout: string;
        stderr: string;
      }>((resolve) => {
        const child = spawn("tar", [
          "-tzf",
          path.join(outputDir, "my-console-v9.8.7.tar.gz"),
        ]);
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      expect(listing.code, listing.stderr).toBe(0);
      expect(listing.stdout).toContain("my-console-bundle/install.sh");
      expect(listing.stdout).not.toContain("vcontrolhub-v0.1.0/");
    } finally {
      await rm(outputDir, { force: true, recursive: true });
    }
  }, 90000);
});

describeOrSkip("scripts/backup-db.sh", () => {
  it("creates database dumps with 0600 permissions so other local accounts cannot read them", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const appDir = await makeAppDir();
    const envFile = path.join(appDir, ".env.local");
    const binDir = path.join(appDir, "bin");
    const backupDir = path.join(appDir, "backups");
    await writeValidEnv(envFile);
    await mkdir(binDir, { recursive: true });
    await mkdir(backupDir, { recursive: true });
    try {
      // Stub pg_dump so the test never touches a real database.
      await writeFile(
        path.join(binDir, "pg_dump"),
        "#!/usr/bin/env bash\nprintf '%s\\n' '-- PostgreSQL database dump' 'SET statement_timeout = 0;' '-- PostgreSQL database dump complete'\n",
      );
      for (const command of ["pg_dump"]) {
        await chmod(path.join(binDir, command), 0o755);
      }

      const outputFile = path.join(backupDir, "perm-check.sql.gz");
      const result = await runScript(path.join(repoRoot, "scripts/backup-db.sh"), {
        cwd: appDir,
        args: [outputFile],
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          APP_DIR: appDir,
          ENV_FILE: envFile,
          BACKUP_DIR: backupDir,
        },
        timeoutMs: 30000,
      });

      expect(result.code, result.stderr).toBe(0);
      const { mode } = await stat(outputFile);
      // 0o777 masks off the file-type bits; the dump must not be group/world readable.
      expect(mode & 0o777).toBe(0o600);
    } finally {
      await rm(appDir, { force: true, recursive: true });
    }
  }, 60000);
});
