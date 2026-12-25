import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  tcpProbe: vi.fn(),
  execRemoteCommand: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { server: { findUnique: mocks.findUnique } } }));
vi.mock("@/lib/server/connectivity", () => ({ tcpProbe: mocks.tcpProbe }));
vi.mock("@/lib/i18n/server-locale-cookie", () => ({ getServerLocale: async () => "en" }));
vi.mock("@/lib/ssh/client", async () => ({
  usesAgentOnly: (await vi.importActual<typeof import("@/lib/ssh/client-connection")>("@/lib/ssh/client-connection")).usesAgentOnly,
  buildSshParamsFromServer: vi.fn(async () => ({ host: "web.test", port: 22, username: "root" })),
  execRemoteCommand: mocks.execRemoteCommand,
  resolvePinnedCustomerSshHost: vi.fn(async (host: string) => host),
}));

import { isUnmanageable } from "@/lib/monitoring/manageability";
import { checkServerNow } from "../monitor";

const endpoint = { teamId: null, host: "web.test", port: 22, username: "root", hostKeySha256: null, managementMode: "DIRECT" as const, agentTokenHash: null };
const row = { id: "srv", enabled: true, origin: "PLATFORM", operatingSystem: "LINUX", sshKey: null, agentMetricsRaw: null, agentMetricsAt: null, agentLastSeenAt: null, ...endpoint };

describe("a server card's live check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue(row);
    mocks.execRemoteCommand.mockRejectedValue(new Error("All configured authentication methods failed"));
  });

  it("[F-21] says the host answered when the port does and the login fails, so the card says not manageable", async () => {
    mocks.tcpProbe.mockResolvedValue({ ok: true, latencyMs: 27 });
    const result = await checkServerNow("srv", endpoint);
    expect(result).toMatchObject({ errorKind: "ssh", probeStatus: "ok", error: expect.stringContaining("The SSH login was refused") });
    expect(isUnmanageable({ enabled: true, ...(result as object) })).toBe(true);
    expect(mocks.tcpProbe).toHaveBeenCalledWith("web.test", 22, expect.any(Number));
  });

  it("[F-21] says the host did not answer when the probe fails too, so the card says offline", async () => {
    mocks.tcpProbe.mockResolvedValue({ ok: false, error: "ETIMEDOUT" });
    const result = await checkServerNow("srv", endpoint);
    expect(result).toMatchObject({ errorKind: "network", probeStatus: "failed" });
    expect(isUnmanageable({ enabled: true, ...(result as object) })).toBe(false);
  });

  it("[R4-4] says only that there are no readings when the login works and the script brings none back", async () => {
    mocks.tcpProbe.mockResolvedValue({ ok: true, latencyMs: 27 });
    for (const answer of [{ stdout: "This is not Linux\n", exitCode: 0 }, { stdout: "", exitCode: 127 }]) {
      mocks.execRemoteCommand.mockResolvedValueOnce(answer);
      const result = await checkServerNow("srv", endpoint);
      expect(result).toMatchObject({ error: expect.any(String) });
      expect(isUnmanageable({ enabled: true, ...(result as object) })).toBe(false);
    }
  });

  it("does not probe a server whose metrics were read", async () => {
    mocks.execRemoteCommand.mockResolvedValue({ stdout: "===CPU===\n2\n0 0 0\n10 20\n===MEM===\n1024 512 512\n", exitCode: 0 });
    const result = await checkServerNow("srv", endpoint);
    expect(result).not.toHaveProperty("error");
    expect(mocks.tcpProbe).not.toHaveBeenCalled();
  });
});
