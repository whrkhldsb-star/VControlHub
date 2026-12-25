import { describe, expect, it, vi } from "vitest";
import { parseNetworkDeviceStats } from "@/lib/monitoring/traffic";
import { parseMonitorScriptOutput } from "@/lib/server/monitor";

vi.mock("@/lib/ssh/client", () => ({
  resolveRemoteRealPath: vi.fn(async ({ remotePath }: { remotePath: string }) => remotePath),
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => {}),
}));

describe("R13 deep remediation regressions", () => {
  it("caps disk and network rows parsed from untrusted monitor output", () => {
    const diskLines = Array.from(
      { length: 400 },
      (_, i) => `/dev/sd${i} 1000 500 500 50% /mnt/d${i}`,
    ).join("\n");
    const netLines = Array.from(
      { length: 120 },
      (_, i) => `eth${i}: 100 1 0 0 0 0 0 0 200 1 0 0 0 0 0 0`,
    ).join("\n");
    const metrics = parseMonitorScriptOutput(
      `---DISK---\n${diskLines}\n---NET---\n${netLines}\n`,
    );
    expect(metrics.disk.length).toBeLessThanOrEqual(256);
    expect(metrics.network.length).toBeLessThanOrEqual(64);
  });

  it("caps parsed /proc/net/dev rows and rejects malformed lines", () => {
    const content = [
      "Inter-|   Receive |  Transmit",
      " face |bytes packets errs drop fifo frame compressed multicast|bytes packets",
      "badline: 1 2 3",
      `${"x".repeat(80)}: 1 0 0 0 0 0 0 0 2 0 0 0 0 0 0 0`,
      ...Array.from(
        { length: 100 },
        (_, i) => `eth${i}: ${i + 1} 0 0 0 0 0 0 0 ${i + 2} 0 0 0 0 0 0 0`,
      ),
    ].join("\n");
    const rows = parseNetworkDeviceStats(content);
    expect(rows.length).toBe(64);
    expect(rows[0]?.iface.length).toBe(64);
    expect(rows[1]?.iface).toBe("eth0");
  });
});
