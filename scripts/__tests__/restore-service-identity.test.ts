import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { optionalRestoreUnitStopped, resolveRestoreAppUser } from "../lib/backup-common.mjs";
const roots: string[] = [];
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
