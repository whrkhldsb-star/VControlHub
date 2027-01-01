import { EventEmitter } from "node:events";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, default: { ...actual, spawn: spawnMock }, spawn: spawnMock };
});

import {
  ARIA2_MANAGED_DAEMON_UNREACHABLE,
  buildAria2Config,
  buildAria2LaunchConfig,
  buildAria2SpawnArgs,
  ensureAria2Daemon,
  getAria2RuntimeConfig,
  getPublicAria2Error,
  isAria2ManagedExternally,
  reapAria2LaunchConfigs,
} from "../service";

afterEach(() => {
  delete process.env.ARIA2_MANAGED_EXTERNALLY;
  delete process.env.ARIA2_RPC_PORT;
  delete process.env.ARIA2_RPC_SECRET;
  spawnMock.mockReset();
});

describe("aria2 runtime config", () => {
  it.each(["::1", "[::1]"])("forms a valid IPv6 RPC authority for %s", host => {
    const config = getAria2RuntimeConfig({ ARIA2_RPC_HOST: host, ARIA2_RPC_SECRET: "test-rpc" });
    expect(new URL(`http://${config.rpcHost}:${config.rpcPort}/jsonrpc`).hostname).toBe("[::1]");
  });

  it("reclaims a dead launcher's temporary config and leaves live launches in place", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aria2-launch-"));
    const live = `.aria2.launch.${process.pid}.123.conf`;
    const dead = ".aria2.launch.2147483647.456.conf";
    const reused = `.aria2.launch.${process.pid}.456.conf`;
    try {
      for (const name of [live, dead, reused, "aria2.conf"]) await writeFile(path.join(dir, name), "test fixture", { mode: 0o600 });
      await utimes(path.join(dir, reused), new Date(0), new Date(0));
      if (process.platform === "linux") {
        await writeFile(path.join(dir, `.aria2.launch.${process.pid}.00000000-0000-0000-0000-000000000000_0.789.conf`), "older launcher", { mode: 0o600 });
      }
      await reapAria2LaunchConfigs(dir);
      expect((await readdir(dir)).sort()).toEqual([live, "aria2.conf"].sort());
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("defaults to portable app-scoped paths and loopback RPC", () => {
    const config = getAria2RuntimeConfig({ APP_DIR: "/opt/whrkhldsb", ARIA2_RPC_SECRET: "custom-token" });

    expect(config.rpcHost).toBe("127.0.0.1");
    expect(config.rpcPort).toBe(6800);
    expect(config.rpcDir).toBe(path.join("/opt/whrkhldsb", "tmp", "aria2"));
    expect(config.rpcConf).toBe(path.join("/opt/whrkhldsb", "tmp", "aria2", "aria2.conf"));
    expect(config.rpcSession).toBe(path.join("/opt/whrkhldsb", "tmp", "aria2", "aria2.session"));
  });

  it("honors explicit RPC host, port, secret, and directory overrides", () => {
    const config = getAria2RuntimeConfig({
      ARIA2_RPC_HOST: "10.0.0.2",
      ARIA2_RPC_PORT: "16800",
      ARIA2_RPC_SECRET: "custom-token",
      ARIA2_RPC_DIR: "/srv/aria2-state",
    });

    expect(config.rpcHost).toBe("10.0.0.2");
    expect(config.rpcPort).toBe(16800);
    expect(config.rpcSecret).toBe("custom-token");
    expect(config.rpcDir).toBe("/srv/aria2-state");
    const options = buildAria2Config(config).split("\n");
    expect(options).toContain("dht-entry-point=router.bittorrent.com:6881");
    expect(options).toContain(`dht-file-path=${path.join(config.rpcDir, "dht.dat")}`);
  });

  it("rejects invalid ports and missing secrets", () => {
    expect(() => getAria2RuntimeConfig({ ARIA2_RPC_PORT: "bad" })).toThrow("ARIA2_RPC_PORT must be a valid TCP port");
    expect(() => getAria2RuntimeConfig({ NODE_ENV: "production" })).toThrow("ARIA2_RPC_SECRET is required");
    expect(() => getAria2RuntimeConfig({ ARIA2_RPC_SECRET: "  " })).toThrow("ARIA2_RPC_SECRET is required");
  });

  it("localizes secret configuration failures without trusting unrelated error text", () => {
    for (const secret of ["", "CHANGE_ME"]) {
      const failure = vi.fn(() => getAria2RuntimeConfig({ ARIA2_RPC_SECRET: secret }));
      expect(failure).toThrow("ARIA2_RPC_SECRET");
      expect(getPublicAria2Error(failure.mock.results[0]?.value, "en")).toContain("secret is not configured");
    }
    expect(getPublicAria2Error(new Error("unrelated ARIA2_RPC_SECRET text"), "en")).toContain("Failed to start");
  });

  it.each(["prefix_REPLACE_WITH_random", "change_me_now", "xChAnGe_ThIs!", "DEFAULT_TOKEN", " app_DeFaUlT_ToKeN "])("rejects template secret %s at runtime", secret => {
    for (const NODE_ENV of ["production", "development"] as const) {
      expect(() => getAria2RuntimeConfig({ NODE_ENV, ARIA2_RPC_SECRET: secret })).toThrow("ARIA2_RPC_SECRET contains a placeholder");
    }
  });

  it.each([" 32f1d08cf2d84d85937182562462f287 ", "nondefault_token", "app_default_token_rotated"])("accepts a configured secret outside the deployment patterns", secret => {
    expect(getAria2RuntimeConfig({ NODE_ENV: "production", ARIA2_RPC_SECRET: secret }).rpcSecret).toBe(secret.trim());
  });

  it("builds an aria2 config from runtime settings without hardcoded /tmp state or persisted RPC secrets", () => {
    const config = getAria2RuntimeConfig({
      APP_DIR: "/opt/whrkhldsb",
      ARIA2_RPC_SECRET: "custom-token",
      ARIA2_RPC_PORT: "16800",
    });
    const text = buildAria2Config(config);

    expect(text).toContain("rpc-listen-port=16800");
    expect(text).not.toContain("custom-token");
    expect(text).not.toContain("rpc-secret=");
    expect(text).toContain(`dir=${path.join("/opt/whrkhldsb", "tmp", "aria2")}`);
    expect(text).not.toContain("/tmp/whrkhldsb-aria2");
    expect(text).not.toContain("\\tmp\\whrkhldsb-aria2");
    const launchConfig = buildAria2LaunchConfig(config);
    expect(launchConfig).toContain("rpc-secret=custom-token");
    expect(buildAria2SpawnArgs("/opt/whrkhldsb/tmp/aria2/.aria2.launch.conf")).toEqual([
      "--conf-path=/opt/whrkhldsb/tmp/aria2/.aria2.launch.conf",
    ]);
    expect(buildAria2SpawnArgs("/opt/whrkhldsb/tmp/aria2/.aria2.launch.conf").join(" ")).not.toContain("custom-token");
  });

  it("leaves no launch configuration when the selected binary is missing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "vch-aria2-"));
    try {
      vi.stubEnv("ARIA2_RPC_SECRET", "unit-test-secret");
      vi.stubEnv("ARIA2_BIN", path.join(dir, "missing"));
      vi.stubEnv("ARIA2_RPC_DIR", dir);
      vi.stubEnv("ARIA2_RPC_PORT", "1");
      vi.stubEnv("ARIA2_MANAGED_EXTERNALLY", "0");
      await expect(ensureAria2Daemon()).rejects.toMatchObject({ code: "ENOENT" });
      expect((await readdir(dir)).filter(name => name.startsWith(".aria2.launch."))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("launches aria2c detached, with only its launch configuration on the command line", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "vch-aria2-"));
    try {
      vi.stubEnv("ARIA2_RPC_SECRET", "unit-test-secret");
      vi.stubEnv("ARIA2_BIN", process.execPath);
      vi.stubEnv("ARIA2_RPC_DIR", dir);
      vi.stubEnv("ARIA2_RPC_PORT", "1");
      vi.stubEnv("ARIA2_MANAGED_EXTERNALLY", "0");
      const child = new EventEmitter();
      spawnMock.mockImplementationOnce(() => {
        queueMicrotask(() => child.emit("error", Object.assign(new Error("cannot execute"), { code: "EACCES" })));
        return child;
      });
      await expect(ensureAria2Daemon()).rejects.toMatchObject({ code: "EACCES" });
      expect(spawnMock).toHaveBeenCalledWith(process.execPath, [expect.stringMatching(/^--conf-path=.*\.aria2\.launch\./)], { detached: true, stdio: "ignore" });
      expect(JSON.stringify(spawnMock.mock.calls)).not.toContain("unit-test-secret");
      expect((await readdir(dir)).filter(name => name.startsWith(".aria2.launch."))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("surfaces missing aria2c as an actionable dependency error", () => {
    expect(getPublicAria2Error(Object.assign(new Error("cannot execute"), { code: "EACCES" }), "en")).not.toContain("not installed");
    expect(getPublicAria2Error(Object.assign(new Error("spawn aria2c ENOENT"), { code: "ENOENT" }))).toBe(
      "未安装 aria2c，无法进行磁力/BT 中继下载。请在服务器上安装 aria2。",
    );
    expect(
      getPublicAria2Error(Object.assign(new Error("spawn aria2c ENOENT"), { code: "ENOENT" }), "en"),
    ).toBe(
      "aria2c is not installed; cannot perform magnet/BT relay download. Please install aria2 on the server.",
    );
  });
});

describe("externally managed aria2 daemon", () => {
  it("recognises the flag in its accepted spellings", () => {
    expect(isAria2ManagedExternally({})).toBe(false);
    expect(isAria2ManagedExternally({ ARIA2_MANAGED_EXTERNALLY: "0" })).toBe(false);
    expect(isAria2ManagedExternally({ ARIA2_MANAGED_EXTERNALLY: "1" })).toBe(true);
    expect(isAria2ManagedExternally({ ARIA2_MANAGED_EXTERNALLY: " true " })).toBe(true);
  });

  it("never spawns its own daemon when the host runs the confined unit; the error names the service", async () => {
    process.env.ARIA2_MANAGED_EXTERNALLY = "1";
    // Nothing listens here, so the RPC probe fails fast and the old code path would spawn.
    process.env.ARIA2_RPC_PORT = "1";
    process.env.ARIA2_RPC_SECRET = "unit-test-secret";
    const failure = await ensureAria2Daemon().catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "ARIA2_MANAGED_EXTERNALLY", message: ARIA2_MANAGED_DAEMON_UNREACHABLE });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(getPublicAria2Error(failure, "en")).toContain("systemctl start <prefix>-aria2.service");
  });
});
