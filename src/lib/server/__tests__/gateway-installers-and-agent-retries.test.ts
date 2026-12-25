/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveOutboundAddresses: vi.fn(),
  statBackingObject: vi.fn(),
  streamStorageFile: vi.fn(),
  assertUploadDiskReserve: vi.fn(async () => undefined),
  storageNodeFindFirst: vi.fn(),
  userStorageAccessFindMany: vi.fn(),
  fileEntryAggregate: vi.fn(),
  fileEntryFindFirst: vi.fn(),
  serverFindUnique: vi.fn(),
  serverUpdateMany: vi.fn(),
}));

vi.mock("@/lib/security/outbound-dns", () => ({
  resolveOutboundAddresses: mocks.resolveOutboundAddresses,
}));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    storageNode: { findFirst: mocks.storageNodeFindFirst },
    userStorageAccess: { findMany: mocks.userStorageAccessFindMany },
    fileEntry: { aggregate: mocks.fileEntryAggregate, findFirst: mocks.fileEntryFindFirst },
    server: { findUnique: mocks.serverFindUnique, updateMany: mocks.serverUpdateMany },
  },
}));
import {
  buildAgentPowerShell,
  buildAgentPython,
  updateServerAgentHeartbeat,
} from "@/lib/server/agent-service";
import { buildInstallDirectGatewayCommand } from "@/lib/server/direct-gateway";
import { buildWindowsDirectGatewaySource } from "@/lib/server/windows-direct-gateway";

describe("gateway installers and agent retries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("S2-P1-1 + S2-P2-1 + S2-P2-2: installers avoid secrets in argv and harden Linux/Windows direct gateways", () => {
    const secret = "direct-gateway-secret-must-not-appear-in-argv";
    const cmd = buildInstallDirectGatewayCommand({
      rootPath: "/data/media",
      secret,
      secretFromStdin: true,
      port: 31888,
    });
    expect(cmd).toContain("IFS= read -r DIRECT_SECRET_INPUT");
    expect(cmd).not.toContain(secret);
    expect(cmd).toContain("timeout = 30");
    expect(cmd).toContain("BoundedSemaphore");
    expect(cmd).toContain("503 Service Unavailable");
    expect(cmd).toContain("TasksMax=128");
    expect(cmd).toContain("MemoryMax=512M");


    const winGateway = buildWindowsDirectGatewaySource({
      rootPath: "/C:/VControlHub/Files",
      publicListen: false,
    });
    expect(winGateway).toContain("CreateRunspacePool");
    expect(winGateway).toContain("$maxWorkers = 16");
    expect(winGateway).toContain("$maxInFlight = 64");
    expect(winGateway).toContain("Send-Plain $context 503 'busy'");
  });

  it("S2-P2-3 + S2-P2-4: agents retry 403 (exit only on 401) and heartbeat preserves stored capabilities", async () => {
    const py = buildAgentPython("https://hub.example.com", "vca_1_secret");
    expect(py).toContain("if exc.status == 401:");
    expect(py).toContain("if status == 401:");
    expect(py).not.toContain("in (401,403)");
    expect(py).toContain('"capabilities":CAPABILITIES,"heartbeatJobId":job["id"]');

    const ps = buildAgentPowerShell("https://hub.example.com");
    expect(ps).toContain("$script:LastStatus -eq 401");
    expect(ps).not.toContain("-in 401,403");
    expect(ps).toContain("capabilities = @('metrics', 'command'); heartbeatJobId = [string]$Job.id");

    // Omitting capabilities in a job heartbeat keeps the server's existing Windows capability list
    mocks.serverFindUnique.mockResolvedValueOnce({
      agentLastSeenAt: new Date(0),
      agentVersion: "1.5.0",
      agentCapabilities: ["metrics", "command"],
      agentLastError: null,
    });
    mocks.serverUpdateMany.mockResolvedValueOnce({ count: 1 });
    await updateServerAgentHeartbeat({
      serverId: "srv_win",
      agentTokenHash: "hash_1",
      version: "1.5.0",
    });
    expect(mocks.serverUpdateMany.mock.calls[0]?.[0]?.data?.agentCapabilities).toEqual(["metrics", "command"]);
  });
});
