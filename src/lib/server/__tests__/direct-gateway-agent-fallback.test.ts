/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { deriveDirectGatewayServerKey } from "../direct-gateway-key";

/**
 * Installing the direct gateway reaches each server the way it can be reached: over SSH the gateway key travels
 * on stdin, never on the command line; an Agent-only Linux server has no stdin to read; a customer's Windows host
 * is reached at the address that was verified for it.
 */
const mocks = vi.hoisted(() => ({
  server: vi.fn(),
  sshParams: vi.fn(),
  execRemoteCommand: vi.fn(),
  writeRemoteFile: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: { server: { update: vi.fn(async () => ({})) } } }));
vi.mock("@/lib/i18n/service-locale", () => ({ serviceT: async () => (key: string) => key }));
vi.mock("@/lib/ssh/client", async () => ({
  usesAgentOnly: (await vi.importActual<typeof import("@/lib/ssh/client-connection")>("@/lib/ssh/client-connection")).usesAgentOnly,
  buildSshParamsFromServer: mocks.sshParams,
  execRemoteCommand: mocks.execRemoteCommand,
  writeRemoteFile: mocks.writeRemoteFile,
}));
vi.mock("@/lib/ssh/ssh-key-crypto", () => ({ decryptServerPassword: (value: string) => `plain:${value}` }));
vi.mock("../service-internals", () => ({ getErrorMessage: (error: unknown) => String(error), safeRevalidatePath: vi.fn() }));
vi.mock("../direct-gateway-state", () => ({
  loadServerForDirectGateway: mocks.server,
  markDirectGatewayEnabledDb: vi.fn(async () => undefined),
  clearDirectGatewayDbState: vi.fn(async () => undefined),
}));
vi.mock("../direct-gateway-plan", () => ({
  getConfiguredDirectAccessSecret: () => "hub-direct-secret",
  probePublicDirectGatewayHealth: vi.fn(async () => ({ ok: true })),
  planGateway: async (_input: unknown, server: { operatingSystem: string; host: string }) => ({
    plan: {
      windows: server.operatingSystem === "WINDOWS", basePath: server.operatingSystem === "WINDOWS" ? "/C:/VControlHub/Files" : "/srv/files", bindAddress: "127.0.0.1", keyVersion: 2,
      publicHost: server.host, autoReverseProxy: false, publicBaseUrl: `http://${server.host}:31888`, isLocalHost: false,
      publicProtocol: "http", publicDomain: null,
    },
  }),
}));

const { applyServerDirectGatewayStateUnderLock } = await import("../service-direct-gateway");

const linux = { id: "srv_linux", operatingSystem: "LINUX", origin: "PLATFORM", host: "203.0.113.10", teamId: "team", sshKey: null, storageNode: null, password: null, hostKeySha256: "SHA256:pin", directGatewayKeyVersion: 2 };
const windows = { ...linux, id: "srv_win", operatingSystem: "WINDOWS", origin: "CUSTOMER", host: "win.customer.example", password: "sealed", storageNode: { username: "Administrator", port: 2222 } };

async function enable(server: { id: string; [field: string]: unknown }) {
  mocks.server.mockResolvedValue(server);
  await applyServerDirectGatewayStateUnderLock({ serverId: server.id, enabled: true, skipPublicHealthProbe: true });
  return mocks.execRemoteCommand.mock.calls.map(([call]) => call as { command: string; stdin?: string; pinCustomerHost?: boolean; host: string });
}

describe("direct gateway install", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.execRemoteCommand.mockResolvedValue({ exitCode: 0, stdout: "DIRECT_DIR=C:\\ProgramData\\VControlHub\\direct-gateway\n", stderr: "" });
  });

  it("hands the gateway key to an SSH server on stdin and keeps it off the command line", async () => {
    mocks.sshParams.mockResolvedValue({ host: linux.host, username: "root", privateKey: "key" });
    const key = deriveDirectGatewayServerKey("hub-direct-secret", linux.id, 2);
    const [install] = await enable(linux);
    expect(install!.stdin).toBe(`${key}\n`);
    expect(install!.command).not.toContain(key);
    expect(install).toHaveProperty("redactCommandWhenDone", false);
  });

  it("sends an Agent-only Linux server nothing on stdin, which its transport does not have, and keeps no text of its job", async () => {
    mocks.sshParams.mockResolvedValue({ host: linux.host, agentServerId: linux.id });
    const key = deriveDirectGatewayServerKey("hub-direct-secret", linux.id, 2);
    const [install] = await enable(linux);
    expect(install).not.toHaveProperty("stdin");
    expect(install!.command).toContain(key);
    expect(install).toHaveProperty("redactCommandWhenDone", true);
  });

  it("reaches a customer's Windows host only at its verified address, and a platform one as before", async () => {
    const calls = await enable(windows);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of [...calls, ...mocks.writeRemoteFile.mock.calls.map(([call]) => call)]) {
      expect(call).toMatchObject({ host: windows.host, port: 2222, username: "Administrator", password: "plain:sealed", pinCustomerHost: true, enforceHostKeyPin: true });
    }
    vi.clearAllMocks();
    mocks.execRemoteCommand.mockResolvedValue({ exitCode: 0, stdout: "DIRECT_DIR=C:\\ProgramData\\VControlHub\\direct-gateway\n", stderr: "" });
    for (const call of await enable({ ...windows, origin: "PLATFORM" })) expect(call).not.toHaveProperty("pinCustomerHost");
  });
});
