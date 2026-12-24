// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  serverUpdate: vi.fn(),
  findProfile: vi.fn(),
  awaitPreviousAgentIdle: vi.fn(),
  removeAgentFromHost: vi.fn(),
  installServerAgentUnderLock: vi.fn(),
  discardInstallSlots: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const client = { server: { update: mocks.serverUpdate }, storageNode: { updateMany: vi.fn(async () => ({ count: 0 })) } };
  return { prisma: { ...client, $transaction: (work: (tx: typeof client) => unknown) => work(client) } };
});
vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: vi.fn(async () => async () => undefined) }));
vi.mock("@/lib/ssh/lifecycle-lock", () => ({ withServerLifecycleLock: (_id: string, work: () => unknown) => work() }));
vi.mock("@/lib/i18n/service-locale", () => ({ serviceT: async () => (key: string) => key }));
vi.mock("@/lib/ssh/client", () => ({ buildSshParamsFromServer: vi.fn(async () => ({ host: "203.0.113.20" })) }));
vi.mock("@/lib/ssh/host-key", () => ({
  isHostKeyReplacement: () => false,
  requireApprovedSshHostKey: vi.fn(async () => "SHA256:approved"),
}));
vi.mock("@/lib/ssh/ssh-key-crypto", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/ssh/ssh-key-crypto")>(),
  assertSshKeyTeam: vi.fn(),
  encryptServerPassword: (value: string) => "enc:" + value,
}));
vi.mock("@/lib/storage/node-root", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/storage/node-root")>(),
  revokeInheritedSftpShares: vi.fn(),
}));
vi.mock("../agent-service", () => ({
  awaitPreviousAgentIdle: mocks.awaitPreviousAgentIdle,
  discardInstallSlots: mocks.discardInstallSlots,
  installServerAgentUnderLock: mocks.installServerAgentUnderLock,
  removeAgentFromHost: mocks.removeAgentFromHost,
  resetAgentForModeChange: () => ({ agentTokenHash: null, agentVersion: null }),
}));
vi.mock("../config", () => ({ normalizeServerInput: (input: unknown) => input }));
vi.mock("../direct-gateway-key", () => ({ mayHaveManagedGateway: () => false, firstDirectGatewayKeyVersion: () => 1 }));
vi.mock("../host-key-reverify", () => ({ auditHostKeyRetrust: vi.fn(), boundStorageNodeWhere: () => ({}) }));
vi.mock("../service-deletion-impact", () => ({ countActiveFileProxies: vi.fn(async () => 0) }));
vi.mock("../duplicate-host", () => ({ assertNoDuplicateServerHost: vi.fn(), lockServerHost: async () => async () => undefined }));
vi.mock("../host-address", () => ({ assertServerHostAllowedForSession: vi.fn(), isLocalHostLiteral: () => false }));
vi.mock("../service-internals", () => ({
  enrichServerForSession: async (server: unknown) => server,
  failureReason: (error: unknown) => String(error),
  sessionForTeamWhere: () => undefined,
  verifyServerSshConnectivity: vi.fn(),
}));
vi.mock("../service-profile-includes", async (importOriginal) => ({
  ...await importOriginal<typeof import("../service-profile-includes")>(),
  findServerProfileForSession: mocks.findProfile,
  savedProfileBinding: (saved: { teamId: string | null }) => ({ teamId: saved.teamId }),
}));
vi.mock("../service-profiles-windows", () => ({ createWindowsServerProfile: vi.fn(), updateWindowsServerProfile: vi.fn() }));

const { updateProfileForPlatform } = await import("../service-profile-writes");
const { updateLinuxServerProfile } = await import("../profiles/update-linux");

const agentHost = {
  id: "srv1", name: "node", host: "203.0.113.10", port: 22, username: "root", teamId: "team1", enabled: true,
  operatingSystem: "LINUX", managementMode: "AGENT", connectionType: "PASSWORD", password: "enc:old", sshKeyId: null, sshKey: null,
  hostKeySha256: "SHA256:pinned", storageNode: null, tags: [], description: null, costAutoSync: false, costMonthlyAmount: null,
  costCurrency: "CNY", costProvider: null, policyTags: [], directGatewayKeyVersion: 1, directGatewayDesiredEnabled: false,
  publicUrl: null, agentTokenHash: "running-agent", agentLastSeenAt: new Date(), agentVersion: "vch-agent/2.1.0",
};
const billing = {};
const t = (key: string) => key;
type Current = Parameters<typeof updateLinuxServerProfile>[0]["current"];

/** The reconfiguration flag the platform writer hands to the Linux writer for a profile edit. */
async function reconfiguration(current: Record<string, unknown>, input: Record<string, unknown>) {
  mocks.findProfile.mockResolvedValueOnce(current);
  const updateLinux = vi.fn(async (edit: { reconfigureAgent: boolean }) => edit.reconfigureAgent);
  return updateProfileForPlatform("srv1", input, null, updateLinux);
}

function edit(current: Record<string, unknown>, input: Record<string, unknown>, reconfigureAgent = true) {
  return { current: current as unknown as Current, input, session: null, billing, reconfigureAgent };
}

describe("a Linux host running the native vch-agent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.awaitPreviousAgentIdle.mockResolvedValue(undefined);
    mocks.removeAgentFromHost.mockResolvedValue({ removed: true });
    mocks.serverUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...agentHost, ...data }));
    mocks.findProfile.mockImplementation(async () => agentHost);
  });

  it("keeps its Agent when only the SSH port changes; a script Agent is reinstalled", async () => {
    await expect(reconfiguration(agentHost, { port: 2222 })).resolves.toBe(false);
    await expect(reconfiguration({ ...agentHost, agentVersion: "1.5.8" }, { port: 2222 })).resolves.toBe(true);
    await expect(reconfiguration({ ...agentHost, agentVersion: null }, { port: 2222 })).resolves.toBe(true);
    // A new host may be another machine: its identity is retired either way.
    await expect(reconfiguration(agentHost, { host: "203.0.113.20" })).resolves.toBe(true);
    await expect(reconfiguration(agentHost, { managementMode: "DIRECT" })).resolves.toBe(true);
  });

  it("stays paired on a new SSH port, and a handover staged for the old endpoint is discarded", async () => {
    const result = await updateLinuxServerProfile(edit(agentHost, { port: 2222, password: "typed" }, false), t);
    expect(mocks.awaitPreviousAgentIdle).not.toHaveBeenCalled();
    expect(mocks.removeAgentFromHost).not.toHaveBeenCalled();
    expect(mocks.installServerAgentUnderLock).not.toHaveBeenCalled();
    expect(mocks.serverUpdate.mock.lastCall![0].data).not.toHaveProperty("agentTokenHash");
    // Its proof bound the old endpoint: left staged, it would keep the paired Agent draining.
    expect(mocks.discardInstallSlots).toHaveBeenCalledOnce();
    expect(result.onboardingWarnings).toEqual([]);
  });

  it("is handed over again on a new host instead of being replaced by the script Agent", async () => {
    const result = await updateLinuxServerProfile(edit(agentHost, { host: "203.0.113.20", password: "typed" }), t);
    expect(mocks.removeAgentFromHost).toHaveBeenCalledOnce();
    expect(mocks.installServerAgentUnderLock).not.toHaveBeenCalled();
    expect(result.onboardingWarnings).toEqual(["backend.server.nativeAgentHandoverRequired"]);
  });

  it("installs the script Agent on a new host when that is what ran before", async () => {
    const script = { ...agentHost, agentVersion: "1.5.8" };
    const result = await updateLinuxServerProfile(edit(script, { host: "203.0.113.20", password: "typed" }), t);
    expect(mocks.installServerAgentUnderLock).toHaveBeenCalledWith("srv1", "team1", { teamId: "team1" });
    expect(result.onboardingWarnings).toEqual([]);
  });
});

describe("retiring a busy Agent's identity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.removeAgentFromHost.mockResolvedValue({ removed: true });
    mocks.serverUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...agentHost, ...data }));
    mocks.findProfile.mockImplementation(async () => agentHost);
  });

  it("waits for the running Agent's receipts before removing it and revoking its credential", async () => {
    mocks.awaitPreviousAgentIdle.mockResolvedValue(undefined);
    await updateLinuxServerProfile(edit({ ...agentHost, agentVersion: "1.5.8" }, { managementMode: "DIRECT", password: "typed" }), t);
    expect(mocks.awaitPreviousAgentIdle).toHaveBeenCalledWith("srv1");
    expect(mocks.awaitPreviousAgentIdle.mock.invocationCallOrder[0]!).toBeLessThan(mocks.removeAgentFromHost.mock.invocationCallOrder[0]!);
    expect(mocks.removeAgentFromHost.mock.invocationCallOrder[0]!).toBeLessThan(mocks.serverUpdate.mock.invocationCallOrder[0]!);
  });

  it("changes nothing while the Agent still runs work it owes a receipt for", async () => {
    mocks.awaitPreviousAgentIdle.mockRejectedValue(new ConflictError("busy"));
    await expect(updateLinuxServerProfile(edit(agentHost, { host: "203.0.113.20", password: "typed" }), t))
      .rejects.toBeInstanceOf(ConflictError);
    expect(mocks.removeAgentFromHost).not.toHaveBeenCalled();
    expect(mocks.serverUpdate).not.toHaveBeenCalled();
    expect(mocks.discardInstallSlots).not.toHaveBeenCalled();
  });
});
