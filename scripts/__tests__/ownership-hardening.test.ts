/**
 * Lightweight contract tests for ownership / deploy-lock hardening.
 * These assert the scripts still contain the anti-root-race guards without
 * requiring root to execute them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");

function read(rel: string) {
  return readFileSync(join(root, rel), "utf8");
}

describe("ownership / deploy lock hardening", () => {
  it("both deployment drivers keep the lock inode and hand no environment file to the build", () => {
    for (const driver of ["install", "upgrade"]) {
      expect(read(`deploy/${driver}.sh`)).toContain("begin_deployment ");
    }
    const sh = read("deploy/lib/release-paths.sh");
    expect(sh).toContain('exec 9>>"${lock}"');
    expect(sh).toContain(': > "${lock}"');
    expect(sh).not.toMatch(/\brm\b[^\n]*\$\{lock\}/);
    expect(sh).toContain('if is_shared_env_path "${file##*/}"; then continue; fi');
  });

  it("sandboxes the SSH WebSocket proxy without blocking outbound SSH", () => {
    const unit = read("deploy/systemd/vcontrolhub-ssh-ws.service.example");
    expect(unit).toMatch(/^PrivateDevices=true$/m);
    expect(unit).toMatch(/^ProtectKernelTunables=true$/m);
    expect(unit).toMatch(/^ProtectKernelModules=true$/m);
    expect(unit).toMatch(/^ProtectControlGroups=true$/m);
    expect(unit).toMatch(/^RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX$/m);
    expect(unit).toMatch(/^CapabilityBoundingSet=$/m);
  });
});
