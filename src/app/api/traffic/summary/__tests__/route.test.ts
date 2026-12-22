import { beforeEach, describe, expect, it, vi } from "vitest";

const { requireApiPermissionMock, readCounters } = vi.hoisted(() => ({
  requireApiPermissionMock: vi.fn(),
  readCounters: vi.fn(() => [
    { iface: "docker0", rxBytes: 1, txBytes: 1 },
    { iface: "eth0", rxBytes: 4096, txBytes: 8192 },
    { iface: "eth1", rxBytes: 2048, txBytes: 1024 },
  ]),
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: requireApiPermissionMock }));
// Mock the sampler, not node:fs: on Windows the route reads adapter counters
// through PowerShell (no /proc/net/dev), so a fs-level mock makes this suite
// depend on the CI runner's real network adapters and process-spawn timing.
vi.mock("@/lib/monitoring/local-network", () => ({ readLocalNetworkDeviceStats: readCounters }));

import { GET } from "../route";

const get = (query = "") => GET(new Request(`http://localhost/api/traffic/summary${query}`) as Parameters<typeof GET>[0]);

describe("traffic summary route", () => {
  beforeEach(() => {
    readCounters.mockClear();
    // The hub host's own interfaces are shown to the platform administrator (customers see their servers).
    requireApiPermissionMock.mockResolvedValue({ session: { userId: "u1", roles: ["admin"] } });
  });

  it("follows the first physical interface, with its rate and its counters", async () => {
    await get();
    const body = await (await get()).json();
    expect(requireApiPermissionMock).toHaveBeenCalledWith("server:read");
    expect(body.currentServer.interfaces.map(({ iface }: { iface: string }) => iface)).toEqual(["docker0", "eth0", "eth1"]);
    expect(body.currentServer.primaryInterface).toMatchObject({ iface: "eth0", rxBytes: 4096, rxLabel: "4.0 KB", rxRateBytesPerSecond: expect.any(Number) });
  });

  it("follows the interface the page names, and the first physical one when that is gone", async () => {
    expect((await (await get("?iface=eth1")).json()).currentServer.primaryInterface).toMatchObject({ iface: "eth1" });
    expect((await (await get("?iface=eth9")).json()).currentServer.primaryInterface).toMatchObject({ iface: "eth0" });
    expect((await get("?iface=")).status).toBe(400);
    expect((await get(`?iface=${"x".repeat(80)}`)).status).toBe(400);
  });

  it("reads each counter once per request and none for a customer's account", async () => {
    await get();
    expect(readCounters).toHaveBeenCalledTimes(1);
    requireApiPermissionMock.mockResolvedValue({ session: { userId: "u1", roles: ["viewer"], currentTeamId: "team" } });
    expect(await (await get()).json()).toMatchObject({ currentServer: { interfaces: [], primaryInterface: null } });
    expect(readCounters).toHaveBeenCalledTimes(1);
  });
});
