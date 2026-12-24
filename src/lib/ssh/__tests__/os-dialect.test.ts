/**
 * Unit tests for OS Dialect abstraction layer
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";

import {
  detectOsDialect,
  parseOsRelease,
  dialectFromOsRelease,
  serviceCommand,
  serializeDialect,
  deserializeDialect,
  DEFAULT_DIALECT,
  type OsDialect,
} from "../os-dialect";

const { remote } = vi.hoisted(() => ({ remote: vi.fn() }));
vi.mock("../client", () => ({ execRemoteCommand: remote }));

it("timestamps a remote uname fallback and rejects an unavailable remote probe", async () => {
  const ssh = { host: "fixture", port: 22, username: "user" };
  remote.mockRejectedValueOnce(new Error("connection lost"));
  await expect(detectOsDialect(ssh)).rejects.toThrow("connection lost");
  remote.mockResolvedValueOnce({ stdout: "", exitCode: 1 }).mockResolvedValueOnce({ stdout: "", exitCode: 1 });
  await expect(detectOsDialect(ssh)).rejects.toThrow();
  remote.mockResolvedValueOnce({ stdout: "", exitCode: 1 }).mockResolvedValueOnce({ stdout: "Linux alpine", exitCode: 0 });
  await expect(detectOsDialect(ssh)).resolves.toMatchObject({ dialect: { distroName: "Alpine (uname fallback)", detectedAt: expect.any(String) }, fallback: true });
  remote.mockResolvedValueOnce({ stdout: "ID=debian\nNAME=\"Debian GNU/Linux\"", exitCode: 0 });
  await expect(detectOsDialect(ssh)).resolves.toMatchObject({ dialect: { distroFamily: "debian" }, fallback: false });
});

// Helper: build a full OsDialect from a base with overrides
function makeDialect(overrides: Partial<OsDialect>): OsDialect {
  return { ...DEFAULT_DIALECT, ...overrides };
}

describe("parseOsRelease", () => {
  it("reads values in single quotes, which os-release allows as well as double ones", () => {
    const info = parseOsRelease("ID='rocky'\nID_LIKE='rhel centos fedora'\nVERSION_ID='9.4'\nPRETTY_NAME='Rocky Linux 9.4 (Blue Onyx)'");
    expect(info).toMatchObject({ id: "rocky", idLike: "rhel centos fedora", versionId: "9.4", prettyName: "Rocky Linux 9.4 (Blue Onyx)" });
    expect(dialectFromOsRelease(info)).toMatchObject({ packageManager: "dnf", distroFamily: "rhel" });
  });

  it("parses standard Debian os-release", () => {
    const content = `PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
NAME="Debian GNU/Linux"
VERSION_ID="12"
VERSION="12 (bookworm)"
ID=debian
HOME_URL="https://www.debian.org/"
SUPPORT_URL="https://www.debian.org/support"
BUG_REPORT_URL="https://bugs.debian.org/"`;
    const result = parseOsRelease(content);
    expect(result.id).toBe("debian");
    expect(result.name).toBe("Debian GNU/Linux");
    expect(result.version).toBe("12 (bookworm)");
    expect(result.prettyName).toBe("Debian GNU/Linux 12 (bookworm)");
    expect(result.idLike).toBe("");
  });

  it("parses Ubuntu with ID_LIKE", () => {
    const content = `NAME="Ubuntu"
VERSION="22.04.3 LTS (Jammy Jellyfish)"
ID=ubuntu
ID_LIKE=debian
PRETTY_NAME="Ubuntu 22.04.3 LTS"`;
    const result = parseOsRelease(content);
    expect(result.id).toBe("ubuntu");
    expect(result.idLike).toBe("debian");
    expect(result.prettyName).toBe("Ubuntu 22.04.3 LTS");
  });

  it("parses Alpine Linux", () => {
    const content = `NAME="Alpine Linux"
ID=alpine
VERSION_ID=3.19
PRETTY_NAME="Alpine Linux v3.19"`;
    const result = parseOsRelease(content);
    expect(result.id).toBe("alpine");
    expect(result.prettyName).toBe("Alpine Linux v3.19");
  });

  it("handles empty input", () => {
    const result = parseOsRelease("");
    expect(result.id).toBe("");
    expect(result.name).toBe("");
  });

  it("handles unquoted values", () => {
    const content = "ID=fedora\nVERSION=39";
    const result = parseOsRelease(content);
    expect(result.id).toBe("fedora");
    expect(result.version).toBe("39");
  });
});

describe("dialectFromOsRelease", () => {
  it("matches Debian", () => {
    const info = parseOsRelease(`ID=debian\nNAME="Debian GNU/Linux"`);
    const dialect = dialectFromOsRelease(info);
    expect(dialect.distroFamily).toBe("debian");
    expect(dialect.packageManager).toBe("apt");
    expect(dialect.serviceManager).toBe("systemd");
  });

  it("matches Ubuntu via ID_LIKE", () => {
    const info = parseOsRelease(`ID=ubuntu\nID_LIKE=debian\nNAME="Ubuntu"`);
    const dialect = dialectFromOsRelease(info);
    expect(dialect.distroFamily).toBe("debian");
    expect(dialect.packageManager).toBe("apt");
  });

  it("matches RHEL", () => {
    const info = parseOsRelease(`ID=rhel\nNAME="Red Hat Enterprise Linux"`);
    const dialect = dialectFromOsRelease(info);
    expect(dialect.distroFamily).toBe("rhel");
    expect(dialect.packageManager).toBe("dnf");
    expect(dialect.serviceManager).toBe("systemd");
  });

  it("matches CentOS", () => {
    const info = parseOsRelease(`ID=centos\nNAME="CentOS Linux"`);
    const dialect = dialectFromOsRelease(info);
    expect(dialect.distroFamily).toBe("rhel");
    expect(dialect.packageManager).toBe("dnf");
  });

  it.each([
    // Releases before 8 have no dnf: the overview named a tool the server does not have.
    ['ID="centos"\nVERSION="7 (Core)"\nVERSION_ID="7"', "yum"],
    ['ID="rhel"\nVERSION="7.9 (Maipo)"\nVERSION_ID="7.9"', "yum"],
    ['ID="ol"\nVERSION="7.9"\nVERSION_ID="7.9"', "yum"],
    ['ID="centos"\nVERSION="8"\nVERSION_ID="8"', "dnf"],
    ['ID="rhel"\nVERSION="9.4 (Plow)"\nVERSION_ID="9.4"', "dnf"],
    ['ID="rocky"\nVERSION="9.3 (Blue Onyx)"\nVERSION_ID="9.3"', "dnf"],
    ["ID=fedora\nVERSION_ID=41", "dnf"],
    // Amazon Linux 1 and 2 use yum; 2023 uses dnf (its version also starts with "2").
    ['ID="amzn"\nVERSION="2"\nVERSION_ID="2"', "yum"],
    ['ID="amzn"\nVERSION="2018.03"\nVERSION_ID="2018.03"', "yum"],
    ['ID="amzn"\nVERSION="2023"\nVERSION_ID="2023"', "dnf"],
  ])("names the package manager the release really has: %s -> %s", (release, expected) => {
    expect(dialectFromOsRelease(parseOsRelease(release)).packageManager).toBe(expected);
  });

  it("matches Alpine", () => {
    const info = parseOsRelease(`ID=alpine\nNAME="Alpine Linux"`);
    const dialect = dialectFromOsRelease(info);
    expect(dialect.distroFamily).toBe("alpine");
    expect(dialect.packageManager).toBe("apk");
    expect(dialect.serviceManager).toBe("openrc");
  });

  it("matches Arch", () => {
    const info = parseOsRelease(`ID=arch\nNAME="Arch Linux"`);
    const dialect = dialectFromOsRelease(info);
    expect(dialect.distroFamily).toBe("arch");
    expect(dialect.packageManager).toBe("pacman");
    expect(dialect.serviceManager).toBe("systemd");
  });

  it("falls back to Debian for unknown distro", () => {
    const info = parseOsRelease(`ID=unknown\nNAME="Unknown OS"`);
    const dialect = dialectFromOsRelease(info);
    // Fallback is Debian preset (backward compatible)
    expect(dialect.distroFamily).toBe("debian");
    expect(dialect.packageManager).toBe("apt");
    expect(dialect.serviceManager).toBe("systemd");
    expect(dialect.distroName).toBe("Unknown OS");
  });

  it("falls back to Debian for empty input", () => {
    const info = parseOsRelease("");
    const dialect = dialectFromOsRelease(info);
    expect(dialect.distroFamily).toBe("debian");
    expect(dialect.packageManager).toBe("apt");
  });
});

describe("serviceCommand", () => {
  it("generates systemd restart with sudo", () => {
    const cmd = serviceCommand("systemd", "restart", "nginx", "sudo -n");
    expect(cmd).toBe("sudo -n systemctl restart -- nginx");
  });

  it("generates systemd status without sudo", () => {
    const cmd = serviceCommand("systemd", "status", "nginx", "sudo -n");
    expect(cmd).toBe("systemctl status --no-pager -l -- nginx");
  });

  it("preserves instance names accepted by hosted commands and rejects option names", () => {
    expect(serviceCommand("systemd", "status", "worker@node:1")).toBe("systemctl status --no-pager -l -- worker@node:1");
    expect(() => serviceCommand("systemd", "status", "-example")).toThrow();
  });

  it("generates systemd reload that restarts only a unit that cannot reload", () => {
    const cmd = serviceCommand("systemd", "reload", "nginx", "sudo -n");
    expect(cmd).toContain("sudo -n systemctl reload -- nginx ||");
    expect(cmd).toContain("systemctl show -p CanReload --value -- nginx");
    expect(cmd).toContain("sudo -n systemctl restart -- nginx");
  });

  describe.skipIf(process.platform === "win32")("the reload command, run against a stand-in systemctl", () => {
    const run = (reloadExit: number, canReload: string) => {
      const dir = mkdtempSync(join(tmpdir(), "reload-"));
      try {
        const log = join(dir, "calls.log");
        writeFileSync(join(dir, "systemctl"), [
          "#!/bin/sh",
          `echo "$*" >> "${log}"`,
          'case "$1" in',
          `  reload) exit ${reloadExit} ;;`,
          `  show) echo ${canReload} ;;`,
          "esac",
          "",
        ].join("\n"));
        chmodSync(join(dir, "systemctl"), 0o755);
        const result = spawnSync("sh", ["-c", serviceCommand("systemd", "reload", "ssh", "")], {
          env: { ...process.env, PATH: `${dir}:/usr/bin:/bin` },
          encoding: "utf8",
        });
        const calls = spawnSync("sh", ["-c", `cat "${log}"`], { encoding: "utf8" }).stdout;
        return { status: result.status, calls: calls.trim().split("\n") };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("does nothing more when the reload worked", () => {
      expect(run(0, "yes")).toEqual({ status: 0, calls: ["reload -- ssh"] });
    });

    it("keeps the old process running and reports the failure when a unit that can reload refuses the config", () => {
      const { status, calls } = run(1, "yes");
      expect(status).toBe(1);
      expect(calls.some((call) => call.startsWith("restart"))).toBe(false);
    });

    it("restarts a unit that has no reload", () => {
      const { status, calls } = run(1, "no");
      expect(status).toBe(0);
      expect(calls).toContain("restart -- ssh");
    });
  });

  it("generates openrc restart", () => {
    const cmd = serviceCommand("openrc", "restart", "nginx", "sudo -n");
    expect(cmd).toBe("sudo -n rc-service nginx restart");
  });

  it("generates openrc status without sudo", () => {
    const cmd = serviceCommand("openrc", "status", "nginx", "sudo -n");
    expect(cmd).toBe("rc-service nginx status");
  });

  it("generates openrc reload (action passed through)", () => {
    const cmd = serviceCommand("openrc", "reload", "nginx", "sudo -n");
    expect(cmd).toBe("sudo -n rc-service nginx reload");
  });

  it("generates sysvinit restart using service command", () => {
    const cmd = serviceCommand("sysvinit", "restart", "nginx", "sudo -n");
    expect(cmd).toBe("sudo -n service nginx restart");
  });

  it("generates sysvinit status without sudo", () => {
    const cmd = serviceCommand("sysvinit", "status", "nginx", "sudo -n");
    expect(cmd).toBe("service nginx status");
  });

  it("generates openrc enable using rc-update", () => {
    const cmd = serviceCommand("openrc", "enable", "nginx", "sudo -n");
    expect(cmd).toBe("sudo -n rc-update add nginx default");
  });

  it("generates sysvinit enable using update-rc.d", () => {
    const cmd = serviceCommand("sysvinit", "enable", "nginx", "sudo -n");
    expect(cmd).toBe("sudo -n update-rc.d nginx enable");
  });
});


describe("serializeDialect / deserializeDialect", () => {
  it("serializes and deserializes correctly", () => {
    const dialect = makeDialect({ distroName: "Debian 12" });
    const json = serializeDialect(dialect);
    expect(typeof json).toBe("string");
    const restored = deserializeDialect(json);
    expect(restored.packageManager).toBe("apt");
    expect(restored.serviceManager).toBe("systemd");
    expect(restored.distroName).toBe("Debian 12");
  });

  it("deserializeDialect returns default for null", () => {
    const dialect = deserializeDialect(null);
    expect(dialect.packageManager).toBe("apt");
    expect(dialect.serviceManager).toBe("systemd");
    // Default is Debian-based
    expect(dialect.distroFamily).toBe("debian");
  });

  it("deserializeDialect returns default for invalid JSON", () => {
    const dialect = deserializeDialect("not valid json");
    expect(dialect.packageManager).toBe("apt");
    expect(dialect.serviceManager).toBe("systemd");
  });

  it("DEFAULT_DIALECT has required fields", () => {
    expect(DEFAULT_DIALECT.packageManager).toBeTruthy();
    expect(DEFAULT_DIALECT.serviceManager).toBeTruthy();
    expect(DEFAULT_DIALECT.distroFamily).toBeTruthy();
    expect(DEFAULT_DIALECT.sudoPattern).toBeTruthy();
  });

  it("deserializeDialect merges parsed fields over defaults", () => {
    const custom = makeDialect({ packageManager: "apk", serviceManager: "openrc", distroFamily: "alpine" });
    const json = serializeDialect(custom);
    const restored = deserializeDialect(json);
    expect(restored.packageManager).toBe("apk");
    expect(restored.serviceManager).toBe("openrc");
    expect(restored.distroFamily).toBe("alpine");
  });

  it("deserializeDialect refuses an imported sudo prefix that is not allowlisted", () => {
    const json = JSON.stringify({ packageManager: "apt", serviceManager: "systemd", sudoPattern: "id >/tmp/pwned; sudo -n" });
    const restored = deserializeDialect(json);
    expect(restored.sudoPattern).toBe("sudo -n");
    expect(serviceCommand("systemd", "restart", "nginx", "touch /tmp/x;")).toBe("sudo -n systemctl restart -- nginx");
    expect(deserializeDialect(JSON.stringify({ packageManager: "apt", serviceManager: "systemd", sudoPattern: "" })).sudoPattern).toBe("");
  });

  it("deserializeDialect falls back to the default for unknown package/service managers", () => {
    expect(deserializeDialect(JSON.stringify({ packageManager: "rm -rf", serviceManager: "systemd" }))).toBe(DEFAULT_DIALECT);
    expect(deserializeDialect(JSON.stringify({ packageManager: "apt", serviceManager: "x; id" }))).toBe(DEFAULT_DIALECT);
  });
});
