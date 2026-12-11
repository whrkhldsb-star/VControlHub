import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ resolve: vi.fn(), csrf: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/security/outbound-dns", () => ({ resolveOutboundAddresses: mocks.resolve, normalizedHostname: (host: string) => host }));
import { exportFileSchema } from "@/lib/system/config-schema";

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/* ── Imported Windows hosts and the orphaned text ───────────────── */

describe("follow-up · imported Windows nodes and dictionary housekeeping", () => {
  it("refuses an imported Windows node the gateway would never be allowed to reach", () => {
    const servers = exportFileSchema.shape.tables.shape.servers;
    const windows = { id: "win", name: "desktop", host: "203.0.113.10", port: 3389, connectionType: "PASSWORD", username: "Administrator", sshKeyId: null,
      description: null, tags: [], enabled: true, publicUrl: null, fileProxyPort: 0, osDialect: null, osInfo: null, createdAt: "2026-01-01", operatingSystem: "WINDOWS" };
    expect(servers.safeParse([windows]).success).toBe(true);
    expect(servers.safeParse([{ ...windows, host: "10.20.0.5" }]).success).toBe(true);
    expect(servers.safeParse([{ ...windows, host: "10.20.0.5", origin: "CUSTOMER" }]).success).toBe(false);
    for (const host of ["127.0.0.1", "localhost", "169.254.169.254", "::1"]) {
      expect(servers.safeParse([{ ...windows, host }]).success, host).toBe(false);
      expect(servers.safeParse([{ ...windows, host, origin: "PLATFORM" }]).success, host).toBe(false);
    }
  });
});
