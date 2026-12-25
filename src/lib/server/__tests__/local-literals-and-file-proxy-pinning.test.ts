import { describe, expect, it } from "vitest";
import { buildFileProxyScript } from "@/lib/server/file-proxy-script";
import { isLocalHostLiteral } from "@/lib/server/host-address";

describe("Round 14 full-system audit regressions", () => {
  it("recognizes expanded local, link-local, metadata, and IPv4-mapped loopback literals", () => {
    expect(isLocalHostLiteral("127.0.0.1")).toBe(true);
    expect(isLocalHostLiteral("0.0.0.0")).toBe(true);
    expect(isLocalHostLiteral("169.254.169.254")).toBe(true);
    expect(isLocalHostLiteral("::ffff:127.0.0.1")).toBe(true);
    expect(isLocalHostLiteral("[fe80::1]")).toBe(true);
    expect(isLocalHostLiteral("fd00:ec2::254")).toBe(true);
    expect(isLocalHostLiteral("sub.localhost")).toBe(true);

    expect(isLocalHostLiteral("203.0.113.25")).toBe(false);
    expect(isLocalHostLiteral("vps.example.com")).toBe(false);
  });

  it("pins direct-gateway file opens with CANONICAL_ROOT, O_NOFOLLOW, and /proc/self/fd verification", () => {
    const script = buildFileProxyScript({
      accessToken: "tok_test",
      expiresAtMs: Date.now() + 60_000,
      serveDir: "/srv/storage",
      port: 19090,
      allowedOrigin: "https://hub.example.com",
    });
    expect(script).toContain("CANONICAL_ROOT = os.path.realpath(SERVE_DIR)");
    expect(script).toContain("O_NOFOLLOW");
    expect(script).toContain("dir_fd=parent");
    expect(script).toContain("/proc/self/fd/");
    expect(script).toContain("def list_directory(self, path):");
  });
});
