// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findProfile: vi.fn(),
  installServerAgent: vi.fn(),
  serverUpdate: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const client = { server: { update: mocks.serverUpdate }, storageNode: { update: vi.fn() } };
  return { prisma: { ...client, $transaction: (work: (tx: typeof client) => unknown) => work(client) } };
});
vi.mock("@/lib/ssh/client", () => ({ buildSshParamsFromServer: vi.fn(async () => ({ host: "203.0.113.9" })), createRemoteDirectory: vi.fn() }));
vi.mock("@/lib/ssh/host-key", () => ({
  isHostKeyReplacement: () => false,
  requireApprovedSshHostKey: vi.fn(async () => "SHA256:pinned"),
  SshHostKeyApprovalRequiredError: class extends Error {},
}));
vi.mock("@/lib/ssh/os-dialect", () => ({ detectOsDialect: vi.fn(async () => ({ dialect: { distroName: "Debian" }, fallback: false })), serializeDialect: () => "{}" }));
vi.mock("@/lib/storage/service-nodes", () => ({ checkStorageNodeHealth: vi.fn() }));
vi.mock("@/lib/ssh/sftp-credentials", () => ({ resolveStorageSshCredentials: vi.fn() }));
vi.mock("../agent-service", () => ({
  installServerAgent: mocks.installServerAgent,
}));
vi.mock("@/lib/ssh/lifecycle-lock", () => ({ withServerExclusive: (_id: string, work: () => unknown) => work() }));
vi.mock("../config", () => ({ normalizeServerInput: (input: unknown) => input }));
vi.mock("../host-key-reverify", () => ({ auditHostKeyRetrust: vi.fn() }));
vi.mock("../service-direct-gateway", () => ({ applyServerDirectGatewayState: vi.fn() }));
vi.mock("../host-address", () => ({ isLocalHostLiteral: () => false }));
vi.mock("../service-internals", () => ({
  enrichServerForSession: async (server: unknown) => server,
  failureReason: (error: unknown) => String(error),
  verifyServerSshConnectivity: vi.fn(),
}));
vi.mock("../service-profile-includes", () => ({
  findServerProfileForSession: mocks.findProfile,
  probeEndpointWhere: (server: { id: string }) => ({ id: server.id }),
  SERVER_PROFILE_INCLUDE: {},
}));

const { toggleServerEnabled } = await import("../profiles/enablement");

const disabledAgentHost = {
  id: "srv1", name: "node", host: "203.0.113.9", port: 22, username: "root", teamId: null, enabled: false,
  operatingSystem: "LINUX", managementMode: "AGENT", connectionType: "PASSWORD", password: "enc:v1:secret", sshKeyId: null, sshKey: null,
  hostKeySha256: "SHA256:pinned", storageNode: null, tags: [], description: null, costAutoSync: false, costMonthlyAmount: null,
  costCurrency: "CNY", costProvider: null, directGatewayDesiredEnabled: false, agentLastSeenAt: null,
};

/**
 * Re-enabling an Agent host with SSH credentials reinstalled the Agent with the script installer. On a host that
 * runs the native vch-agent this replaced it with the older Python generation without a word.
 */
describe("re-enabling an Agent host", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.serverUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...disabledAgentHost, ...data }));
  });

  it("does not re-enable a host when a stale page repeats disable", async () => {
    mocks.findProfile.mockResolvedValue(disabledAgentHost);
    await toggleServerEnabled("srv1", null, undefined, false);
    expect(mocks.serverUpdate).not.toHaveBeenCalled();
    expect(mocks.installServerAgent).not.toHaveBeenCalled();
  });

  it("keeps the native vch-agent the host runs", async () => {
    mocks.findProfile.mockResolvedValue({ ...disabledAgentHost, agentVersion: "vch-agent/1.4.0" });
    const result = await toggleServerEnabled("srv1");
    expect(mocks.installServerAgent).not.toHaveBeenCalled();
    expect(result.onboardingWarnings).toEqual([]);
  });

  it.each([["1.5.8"], [null]])("reinstalls a script Agent (version %s)", async agentVersion => {
    mocks.findProfile.mockResolvedValue({ ...disabledAgentHost, agentVersion });
    await toggleServerEnabled("srv1");
    expect(mocks.installServerAgent).toHaveBeenCalledWith("srv1", null, { id: "srv1" });
  });
});
