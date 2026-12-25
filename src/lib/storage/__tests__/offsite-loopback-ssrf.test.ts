import { afterEach, describe, expect, it, vi } from "vitest";
import { isBlockedIpAddress } from "@/lib/security/ip-blocklist";
import { S3Client } from "@/lib/storage/offsite/s3-client";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("P1-3: S3 client loopback SSRF hardening", () => {
  it("separates allowPrivate from allowLoopback in isBlockedIpAddress", () => {
    // Private LAN (RFC 1918) allowed when allowPrivate: true, allowLoopback: false
    expect(isBlockedIpAddress("10.0.0.5", { allowPrivate: true, allowLoopback: false })).toBe(false);
    expect(isBlockedIpAddress("192.168.1.20", { allowPrivate: true, allowLoopback: false })).toBe(false);
    // All loopback encodings must stay blocked when allowLoopback: false
    for (const loopback of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::7f00:1", "0.0.0.0"]) {
      expect(isBlockedIpAddress(loopback, { allowPrivate: true, allowLoopback: false }), loopback).toBe(true);
    }
    // Link-local & EC2 metadata always blocked
    expect(isBlockedIpAddress("169.254.169.254", { allowPrivate: true, allowLoopback: true })).toBe(true);
    expect(isBlockedIpAddress("fd00:ec2::254", { allowPrivate: true, allowLoopback: true })).toBe(true);
  });

  it("rejects IPv6-mapped/compatible loopback S3 endpoints", () => {
    for (const endpoint of [
      "http://[::ffff:7f00:1]:9000",
      "http://[::7f00:1]:9000",
      "http://127.0.0.2:9000",
      "http://[::1]:9000",
      "http://169.254.169.254:9000",
    ]) {
      expect(
        () =>
          new S3Client({
            endpoint,
            region: "us-east-1",
            bucket: "backups",
            accessKeyId: "AKIA_TEST",
            secretAccessKey: "SECRET_TEST",
          }),
        endpoint,
      ).toThrow(/loopback|metadata/i);
    }
  });
});
