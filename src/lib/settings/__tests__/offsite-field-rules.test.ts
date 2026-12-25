// @vitest-environment node
import { describe, expect, it } from "vitest";

import { encrypt } from "@/lib/crypto/service";
import { ValidationError } from "@/lib/errors";
import { expandIpv6Address, isBlockedIpAddress } from "@/lib/security/ip-blocklist";
import { validateSettingBindings } from "../bindings";
import { offsiteFieldProblem } from "../offsite-fields";

const valid = { enabled: true, endpoint: "https://s3.example.com", bucket: "vch-backups", pathPrefix: "vcontrolhub/" };
const save = (writes: Record<string, string>, current: Record<string, string> = {}) =>
  validateSettingBindings(new Map(Object.entries(current)), new Map(Object.entries(writes)));
const refusal = (writes: Record<string, string>, current?: Record<string, string>) => {
  try {
    save(writes, current);
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    return { message: (error as ValidationError).message, field: ((error as ValidationError).details as { field: string }).field };
  }
  throw new Error("the save was not refused");
};

describe("offsite endpoint, bucket and prefix", () => {
  it.each([
    ["not a url", "offsite.endpoint", "settingsClient.validate.offsite.endpoint.notUrl"],
    ["ftp://s3.example.com", "offsite.endpoint", "settingsClient.validate.offsite.endpoint.notUrl"],
    ["http://127.0.0.1:9", "offsite.endpoint", "settingsClient.validate.offsite.endpoint.blockedHost"],
    ["http://[::1]:9000", "offsite.endpoint", "settingsClient.validate.offsite.endpoint.blockedHost"],
    ["http://169.254.169.254", "offsite.endpoint", "settingsClient.validate.offsite.endpoint.blockedHost"],
    ["https://key:secret@s3.example.com", "offsite.endpoint", "settingsClient.validate.offsite.endpoint.credentials"],
    ["https://s3.example.com/?region=x", "offsite.endpoint", "settingsClient.validate.offsite.endpoint.query"],
  ])("[P3-11] names what is wrong with the endpoint %j", (endpoint, field, reason) => {
    expect(offsiteFieldProblem({ ...valid, endpoint })).toEqual({ field, reason });
  });

  it("[P3-11] takes a private network endpoint, and names a bad bucket or a missing prefix under their own fields", () => {
    expect(offsiteFieldProblem({ ...valid, endpoint: "http://10.0.0.5:9000" })).toBeNull();
    expect(offsiteFieldProblem({ ...valid, bucket: "my_bucket" })?.field).toBe("offsite.bucket");
    expect(offsiteFieldProblem({ ...valid, bucket: "192.168.1.10" })?.field).toBe("offsite.bucket");
    expect(offsiteFieldProblem({ ...valid, pathPrefix: "/" })?.field).toBe("offsite.pathPrefix");
    expect(offsiteFieldProblem({ ...valid, pathPrefix: "backups" })).toBeNull();
    expect(offsiteFieldProblem({ ...valid, enabled: false, pathPrefix: "" })).toBeNull();
  });

  it("[P3-11] refuses the save with the form's sentence and the field's name, never its key", () => {
    const endpoint = refusal({ "offsite.enabled": "true", "offsite.endpoint": "not a url", "offsite.bucket": "vch", "offsite.pathPrefix": "p/" });
    expect(endpoint.field).toBe("offsite.endpoint");
    expect(endpoint.message).toContain("http://");
    const prefix = refusal({ "offsite.enabled": "true", "offsite.endpoint": "https://s3.example.com", "offsite.pathPrefix": "" });
    expect(prefix.field).toBe("offsite.pathPrefix");
    const provider = refusal({ "offsite.provider": "dropbox" });
    expect(provider.message).toContain("“异地备份（S3 兼容） · 提供商”");
    const credential = refusal({ "smtp.host": "smtp.new.example.com" }, { "smtp.host": "smtp.old.example.com", "smtp.pass": encrypt("old-password") });
    expect(credential.message).toContain("“邮件通知（SMTP） · 密码”");
    for (const message of [endpoint.message, prefix.message, provider.message, credential.message]) {
      expect(message).not.toMatch(/offsite\.|smtp\.|settingsClient\./);
    }
  });

  it("reads IPv6 literals with the URL parser, as the browser does", () => {
    expect(expandIpv6Address("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(expandIpv6Address("[::ffff:127.0.0.1]")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(expandIpv6Address("fe80::1%eth0")).toBeNull();
    expect(expandIpv6Address("1::2::3")).toBeNull();
    expect(expandIpv6Address("example.com")).toBeNull();
    expect(isBlockedIpAddress("::ffff:169.254.169.254", { allowPrivate: true, allowLoopback: false })).toBe(true);
    expect(isBlockedIpAddress("2606:4700::1111")).toBe(false);
  });
});
