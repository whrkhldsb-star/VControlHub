// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { createRemoteDirectory, execRemoteCommand } from "@/lib/ssh/client";
import { encryptServerPassword } from "@/lib/ssh/ssh-key-crypto";
import { authenticateServerAgent, claimNextServerAgentJob, completeServerAgentJob, issueServerAgentToken, updateServerAgentHeartbeat } from "../agent-service";
import { toggleServerEnabled, updateServerProfile } from "../service-profiles";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

/**
 * An edit of the connection now asks the host for its key first (probeSshHostKey, the call that passes
 * `onHostKeySha256`) and checks the login after it. A one-shot rejection queued on the mock was spent by that
 * probe, which keeps the saved pin when the host does not answer, and the login check then passed. A refusal set
 * here is spent by the first call that is not the probe: the login check.
 */
const sshFixture = vi.hoisted(() => ({ refuseNextLogin: null as string | null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/ssh/client", async (original) => ({
  ...await original<typeof import("@/lib/ssh/client")>(),
  createRemoteDirectory: vi.fn(),
  execRemoteCommand: vi.fn(async (input: { onHostKeySha256?: unknown }) => {
    if (sshFixture.refuseNextLogin && !input.onHostKeySha256) {
      const message = sshFixture.refuseNextLogin;
      sshFixture.refuseNextLogin = null;
      throw new Error(message);
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  }),
}));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("management mode changes (PostgreSQL)", () => {
  const prefix = `mode-${randomUUID()}`;
  beforeAll(() => {
    assertDisposableTestDatabase();
  });
  afterAll(async () => {
    await prisma.storageNode.deleteMany({ where: { name: { startsWith: prefix } } });
    await prisma.server.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.team.deleteMany({ where: { id: { startsWith: prefix } } });
    await prisma.$disconnect();
  });

  it.each(["server", "storage"])("discards both pins when the %s endpoint changes during re-enablement", async (endpoint) => {
    const id = prefix + "-enable-" + endpoint;
    await prisma.team.create({ data: { id, slug: id, name: id } });
    const host = id + ".test";
    await prisma.server.create({ data: {
      id, teamId: id, name: id, host, username: "ops", enabled: false,
      connectionType: "PASSWORD", password: encryptServerPassword("fixture"), managementMode: "DIRECT",
    } });
    const node = await prisma.storageNode.create({ data: {
      teamId: id, serverId: id, name: id, driver: "SFTP", basePath: "/srv/files", port: 22,
    } });
    vi.mocked(createRemoteDirectory).mockImplementationOnce(async () => {
      if (endpoint === "server") await prisma.server.update({ where: { id }, data: { host: "new-" + host } });
      else await prisma.storageNode.update({ where: { id: node.id }, data: { port: 2222 } });
    });
    await expect(toggleServerEnabled(id, null, "SHA256:previous-endpoint")).rejects.toMatchObject({ status: 409 });
    const current = await prisma.server.findUniqueOrThrow({ where: { id }, include: { storageNode: true } });
    expect(current).toMatchObject({
      enabled: false, teamId: id, host: endpoint === "server" ? "new-" + host : host,
      hostKeySha256: null, osDialect: null, storageNode: { hostKeySha256: null, port: endpoint === "storage" ? 2222 : 22 },
    });
  });

  it("verifies new Linux credentials before retiring the old identity and its jobs", async () => {
    const id = prefix + "-linux";
    await prisma.server.create({ data: { id, name: id, host: id + ".test", username: "ops", connectionType: "PASSWORD", password: "retained",
      hostKeySha256: "SHA256:fixture", managementMode: "AGENT", enabled: false } });
    const old = await issueServerAgentToken(id);
    const identity = (await authenticateServerAgent(old))!;
    await updateServerAgentHeartbeat({ serverId: id, agentTokenHash: identity.agentTokenHash, version: "old" });
    const queued = await prisma.serverAgentJob.create({ data: { serverId: id, command: "fixture" } });
    const running = await prisma.serverAgentJob.create({ data: { serverId: id, command: "fixture", status: "CLAIMED" } });
    await expect(updateServerProfile(id, { managementMode: "DIRECT" })).rejects.toThrow(/SSH/);
    const sshCalls = vi.mocked(execRemoteCommand).mock.calls.length;
    sshFixture.refuseNextLogin = "fixture login refused";
    await expect(updateServerProfile(id, { managementMode: "DIRECT", password: "incorrect" })).rejects.toThrow(/fixture login refused/);
    // The host-key probe ran first and did not take the refusal: the login check did.
    expect(sshFixture.refuseNextLogin).toBeNull();
    expect(vi.mocked(execRemoteCommand).mock.calls.slice(sshCalls).map(([input]) => Boolean(input.onHostKeySha256))).toEqual([true, false]);
    expect(await authenticateServerAgent(old)).toBeTruthy();
    expect((await prisma.serverAgentJob.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe("PENDING");

    await prisma.agentInstallSlot.create({ data: { serverId: id, purpose: "unified", payload: { proof: "0".repeat(64) }, expiresAt: new Date(Date.now() + 60_000) } });
    // A polling Agent would first report the job it claimed. This one went silent: the switch retires the job
    // with an unknown outcome instead of waiting for a receipt that cannot come.
    await prisma.server.update({ where: { id }, data: { agentLastSeenAt: new Date(Date.now() - 10 * 60_000) } });
    const direct = await updateServerProfile(id, { managementMode: "DIRECT", password: "new credential" });
    expect(await prisma.agentInstallSlot.count({ where: { serverId: id } })).toBe(0);
    expect(direct.agent).toMatchObject({ online: false, version: null, capabilities: [] });
    expect(await authenticateServerAgent(old)).toBeNull();
    expect(await prisma.serverAgentJob.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: "CANCELLED", completedAt: expect.any(Date) });
    expect(await prisma.serverAgentJob.findUniqueOrThrow({ where: { id: running.id } })).toMatchObject({ status: "CANCELLED", completedAt: null });
    await expect(issueServerAgentToken(id)).rejects.toThrow();

    await expect(updateServerProfile(id, { managementMode: "AGENT" })).rejects.toThrow(/SSH/);
    await updateServerProfile(id, { managementMode: "AGENT", password: "new credential" });
    expect(await authenticateServerAgent(old)).toBeNull();
    const fresh = await issueServerAgentToken(id);
    expect(await authenticateServerAgent(fresh)).toBeTruthy();
    expect(await updateServerAgentHeartbeat({ serverId: id, agentTokenHash: identity.agentTokenHash, version: "old" })).toBe(false);
    const next = await prisma.serverAgentJob.create({ data: { serverId: id, command: "fixture" } });
    expect(await claimNextServerAgentJob(id, identity.agentTokenHash)).toEqual({ status: "invalid_credential" });
    const freshHash = (await authenticateServerAgent(fresh))!.agentTokenHash;
    expect(await claimNextServerAgentJob(id, freshHash)).toEqual({ status: "suspended" });
    await prisma.server.update({ where: { id }, data: { enabled: true } });
    expect(await claimNextServerAgentJob(id, freshHash)).toMatchObject({ status: "claimed", job: { id: next.id } });
  });

  it("retires the previous identity when the Agent address changes in the same mode", async () => {
    for (const operatingSystem of ["LINUX", "WINDOWS"] as const) {
      const id = prefix + "-move-" + operatingSystem;
      // Inventory tests populate 192.0.2.0/24 in this database. Linux accepts a
      // unique hostname; the Windows RDP schema requires a literal IPv4 address.
      const host = operatingSystem === "LINUX" ? id.toLowerCase() + ".test" : "203.0.113.217";
      await prisma.server.create({ data: { id, name: id, host, port: operatingSystem === "LINUX" ? 22 : 3389,
        operatingSystem, username: "ops", managementMode: "AGENT", enabled: false, connectionType: "PASSWORD", password: "old", rdpPassword: "old" } });
      const token = await issueServerAgentToken(id);
      const pending = await prisma.serverAgentJob.create({ data: { serverId: id, command: "fixture" } });
      await updateServerProfile(id, operatingSystem === "WINDOWS"
        ? { host: "203.0.113.219", rdpPassword: "new" }
        : { port: 2222, password: "new", approvedHostKeySha256: "SHA256:fixture" });
      expect(await authenticateServerAgent(token)).toBeNull();
      expect(await prisma.serverAgentJob.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "CANCELLED" });
    }
  });

  it("lets a Windows Agent report the work it has claimed before a new address retires it", async () => {
    const id = prefix + "-busy-windows";
    await prisma.server.create({ data: { id, name: id, host: "203.0.113.221", port: 3389, username: "Admin", operatingSystem: "WINDOWS",
      connectionType: "PASSWORD", password: "old", rdpPassword: "old", managementMode: "AGENT" } });
    const { agentTokenHash } = (await authenticateServerAgent(await issueServerAgentToken(id)))!;
    await updateServerAgentHeartbeat({ serverId: id, agentTokenHash, version: "busy" });
    const job = await prisma.serverAgentJob.create({ data: { serverId: id, command: "fixture" } });
    expect(await claimNextServerAgentJob(id, agentTokenHash)).toMatchObject({ status: "claimed", job: { id: job.id } });
    const edited = updateServerProfile(id, { host: "203.0.113.222", rdpPassword: "new" });
    // The edit holds the lock of the new address and waits; the receipt still arrives over the old credential.
    await expect.poll(async () => (await prisma.$queryRaw<unknown[]>`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 45070::oid`).length).toBeGreaterThan(0);
    await expect(completeServerAgentJob({ serverId: id, agentTokenHash, jobId: job.id, exitCode: 0 })).resolves.toBe(true);
    // Only then is it asked to remove itself.
    const removal = await vi.waitFor(async () => {
      const claim = await claimNextServerAgentJob(id, agentTokenHash);
      if (claim.status !== "claimed") throw new Error(claim.status);
      return claim.job.id;
    });
    await completeServerAgentJob({ serverId: id, agentTokenHash, jobId: removal, exitCode: 0 });
    await edited;
    expect(await prisma.serverAgentJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "COMPLETED", exitCode: 0 });
    expect(await prisma.server.findUniqueOrThrow({ where: { id } })).toMatchObject({ host: "203.0.113.222", agentTokenHash: null });
  });

  it("revokes an offline Windows Agent while preserving its separate SFTP binding", async () => {
    const id = prefix + "-windows";
    await prisma.server.create({ data: { id, name: "Windows fixture", host: "203.0.113.218", port: 3389, username: "Admin", operatingSystem: "WINDOWS",
      connectionType: "PASSWORD", password: "sftp fixture", rdpPassword: "retained", managementMode: "AGENT" } });
    await prisma.storageNode.create({ data: { serverId: id, name: id, driver: "SFTP", basePath: "/C:/files", port: 2222, username: "files" } });
    const old = await issueServerAgentToken(id);
    await expect(updateServerProfile(id, { managementMode: "DIRECT" })).rejects.toThrow();
    expect(await authenticateServerAgent(old)).toBeTruthy();
    await prisma.agentInstallSlot.create({ data: { serverId: id, purpose: "windows", payload: { proof: "0".repeat(64) }, expiresAt: new Date(Date.now() + 60_000) } });
    const direct = await updateServerProfile(id, { managementMode: "DIRECT", rdpPassword: "new RDP fixture" });
    expect(await prisma.agentInstallSlot.count({ where: { serverId: id } })).toBe(0);
    expect(direct.onboardingWarnings.join(" ")).toMatch(/Agent/i);
    expect(await authenticateServerAgent(old)).toBeNull();
    const agent = await updateServerProfile(id, { managementMode: "AGENT" });
    expect(agent.agent.online).toBe(false);
    const row = await prisma.server.findUniqueOrThrow({ where: { id }, include: { storageNode: true } });
    expect(row).toMatchObject({ agentTokenHash: null, password: "sftp fixture", storageNode: { port: 2222, username: "files" } });
  });
});
