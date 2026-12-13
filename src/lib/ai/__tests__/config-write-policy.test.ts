import { describe, expect, it } from "vitest";

import { isConfigPathWritable, normalizeExpectedBefore, requiresConfigExplicitAck } from "../config-write-policy";
import { classifyConfigWritePath, isProtectedConfigAction } from "@/lib/command";

describe("config-write-policy (two-tier classification)", () => {
  it.each([
    ["relative/path.conf", "relative"],
    ["etc/nginx.conf", "relative"],
    ["/etc/../etc/shadow", "traversal"],
    ["/srv/app/../../etc/passwd", "traversal"],
    ["/etc/app\0.conf", "null_byte"],
    ["/etc/app\n.conf", "malformed"],
    ["/etc/app conf", "malformed"],
    ["/etc/app;reboot", "malformed"],
    ["/etc/nginx/", "malformed"],
    ["/", "malformed"],
    ["", "malformed"],
  ])("refuses malformed path %j (%s)", (path, reason) => {
    expect(classifyConfigWritePath(path)).toMatchObject({ allowed: false, tier: "refused", reason });
  });

  it("refuses non-strings", () => {
    expect(classifyConfigWritePath(undefined)).toMatchObject({ allowed: false, reason: "malformed" });
    expect(classifyConfigWritePath(42)).toMatchObject({ allowed: false, reason: "malformed" });
  });

  it.each(["/proc/1/environ", "/proc/sys/kernel/hostname", "/sys/kernel/foo", "/dev/sda", "/run/app.conf", "/var/run/app.conf"])(
    "refuses pseudo-filesystem path %s",
    (path) => {
      expect(classifyConfigWritePath(path)).toMatchObject({ allowed: false, reason: "pseudo_filesystem" });
    },
  );

  it("refuses the platform's own backup root and everything under it", () => {
    for (const path of [
      "/var/backups/vcontrolhub-config",
      "/var/backups/vcontrolhub-config/cfg_x/orig",
      "/var/backups/vcontrolhub-config/cfg_x/meta.json",
      "//var/backups/./vcontrolhub-config/cfg_x/meta.json",
    ]) {
      expect(classifyConfigWritePath(path), path).toMatchObject({ allowed: false, reason: "sensitive_system_path" });
    }
  });

  it.each(["/etc/shadow", "/etc/sudoers", "/etc/sudoers.d/90-ai", "/etc/ssh/ssh_host_ed25519_key", "/etc/kubernetes/admin.conf", "/etc/ld.so.preload", "/etc/pam.d/common-auth"])(
    "refuses sensitive system path %s",
    (path) => {
      expect(classifyConfigWritePath(path)).toMatchObject({ allowed: false, reason: "sensitive_system_path" });
    },
  );

  it.each(["/root/.ssh/authorized_keys", "/home/app/.ssh/config", "/home/app/.aws/config", "/home/app/.gnupg/gpg.conf", "/home/app/.config/gcloud/creds.json"])(
    "refuses whole-segment credential store %s",
    (path) => {
      expect(classifyConfigWritePath(path)).toMatchObject({ allowed: false, reason: "sensitive_segment" });
    },
  );

  it("runs the refusal tier BEFORE the protected tier", () => {
    // A credential-shaped name inside a credential store is refused, never merely protected.
    expect(classifyConfigWritePath("/root/.ssh/id_rsa.pem")).toMatchObject({ allowed: false, reason: "sensitive_segment" });
    expect(classifyConfigWritePath("/home/app/.aws/.env")).toMatchObject({ allowed: false, reason: "sensitive_segment" });
    expect(classifyConfigWritePath("/var/backups/vcontrolhub-config/x/.env")).toMatchObject({ allowed: false, reason: "sensitive_system_path" });
    expect(classifyConfigWritePath("/proc/self/root/srv/app/.env")).toMatchObject({ allowed: false, reason: "pseudo_filesystem" });
  });

  it.each(["/srv/app/.env", "/srv/app/.env.production", "/etc/ssl/private/site.key", "/etc/ssl/site.pem", "/srv/app/prod.env"])(
    "protects (but allows) credential-shaped file %s",
    (path) => {
      expect(classifyConfigWritePath(path)).toEqual({ allowed: true, tier: "protected", protected: true, path });
    },
  );

  it("allows ordinary config files and returns the canonical path", () => {
    expect(classifyConfigWritePath(" /etc/nginx/nginx.conf ")).toEqual({
      allowed: true, tier: "standard", protected: false, path: "/etc/nginx/nginx.conf",
    });
    expect(classifyConfigWritePath("//etc/./nginx//conf.d/site.conf")).toMatchObject({ allowed: true, path: "/etc/nginx/conf.d/site.conf" });
    expect(isConfigPathWritable("/srv/app/config.yml")).toBe(true);
    expect(isConfigPathWritable("/etc/shadow")).toBe(false);
  });

  it("flags protected config actions only for config tools", () => {
    expect(isProtectedConfigAction("modify_config", { configPath: "/srv/app/.env" })).toBe(true);
    expect(isProtectedConfigAction("rollback_config", { configPath: "/srv/app/.env" })).toBe(true);
    expect(isProtectedConfigAction("modify_config", { configPath: "/etc/nginx/nginx.conf" })).toBe(false);
    expect(isProtectedConfigAction("execute_command", { configPath: "/srv/app/.env" })).toBe(false);
    expect(isProtectedConfigAction("modify_config", { configPath: "/root/.ssh/x.pem" })).toBe(false);
  });

  it("normalizes the compare-and-swap expectation", () => {
    expect(normalizeExpectedBefore("a".repeat(64))).toBe("a".repeat(64));
    expect(normalizeExpectedBefore("absent")).toBe("absent");
    expect(normalizeExpectedBefore("A".repeat(64))).toBe("*");
    expect(normalizeExpectedBefore("'; rm -rf /")).toBe("*");
    expect(normalizeExpectedBefore(undefined)).toBe("*");
  });

  it("forces explicit acknowledgement for protected paths AND unavailable standard previews", () => {
    expect(requiresConfigExplicitAck("modify_config", { configPath: "/srv/app/.env", expectedBeforeSha256: "a".repeat(64) })).toBe(true);
    expect(requiresConfigExplicitAck("modify_config", { configPath: "/etc/nginx/app.conf", expectedBeforeSha256: "*" })).toBe(true);
    expect(
      requiresConfigExplicitAck("modify_config", {
        configPath: "/etc/nginx/app.conf",
        expectedBeforeSha256: "a".repeat(64),
        configPreview: { status: "unavailable" },
      }),
    ).toBe(true);
    expect(
      requiresConfigExplicitAck("modify_config", {
        configPath: "/etc/nginx/app.conf",
        expectedBeforeSha256: "a".repeat(64),
        configPreview: { status: "diff" },
      }),
    ).toBe(false);
    expect(
      requiresConfigExplicitAck("modify_config", {
        configPath: "/etc/nginx/app.conf",
        expectedBeforeSha256: "absent",
        configPreview: { status: "new_file" },
      }),
    ).toBe(false);
  });
});
