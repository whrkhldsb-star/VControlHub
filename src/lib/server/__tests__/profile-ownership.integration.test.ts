// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { acquireAdvisoryLock, getLockKeys } from "@/lib/concurrency/advisory-lock";
import { prisma } from "@/lib/db";
import { createRemoteDirectory } from "@/lib/ssh/client";
import { requireApprovedSshHostKey } from "@/lib/ssh/host-key";
import { checkStorageNodeHealth } from "@/lib/storage/service-nodes";
import { executeCommandWithAgent } from "@/lib/command/agent-dispatch";
import { listCommandTargetOptions } from "@/lib/command/request-submission";
import { installServerAgent } from "../agent-service";
import { getServerInventory, getServerOperationTargets } from "../inventory";
import { probePublicDirectGatewayHealth } from "../service-direct-gateway";
import { createServerProfile, toggleServerEnabled, updateServerProfile } from "../service-profiles";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../service-direct-gateway", async original => ({
  ...await original<typeof import("../service-direct-gateway")>(),
  probePublicDirectGatewayHealth: vi.fn(),
}));
vi.mock("../agent-service", async original => ({
  ...await original<typeof import("../agent-service")>(),
  installServerAgent: vi.fn(),
}));
vi.mock("@/lib/ssh/client", async original => ({
  ...await original<typeof import("@/lib/ssh/client")>(),
  createRemoteDirectory: vi.fn(),
  execRemoteCommand: vi.fn(async () => ({ stdout: "vcontrolhub-ssh-ready", stderr: "", exitCode: 0 })),
}));
vi.mock("@/lib/ssh/host-key", async original => ({
  ...await original<typeof import("@/lib/ssh/host-key")>(),
  requireApprovedSshHostKey: vi.fn(async () => "SHA256:fixture"),
}));
vi.mock("@/lib/storage/service-nodes", () => ({ checkStorageNodeHealth: vi.fn(async () => ({ healthStatus: "HEALTHY" })) }));

async function waitForHostLock(host: string) {
  const { k1, k2 } = getLockKeys("server-host", host);
  await expect.poll(async () => {
    const [row] = await prisma.$queryRaw<{ waiting: boolean }[]>`
      SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
        AND classid = ${k1 >>> 0}::oid AND objid = ${k2 >>> 0}::oid) AS waiting`;
    return row?.waiting;
  }).toBe(true);
}

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("server profile writes on PostgreSQL", () => {
  const prefix = "profile-" + randomUUID().slice(0, 8);
  const teams = [prefix + "-a", prefix + "-b"];
  beforeAll(async () => {
    assertDisposableTestDatabase();
    await prisma.team.createMany({ data: teams.map(id => ({ id, name: id, slug: id })) });
  });
  afterAll(async () => {
    await prisma.storageNode.deleteMany({ where: { teamId: { in: teams } } });
    await prisma.server.deleteMany({ where: { teamId: { in: teams } } });
    await prisma.team.deleteMany({ where: { id: { in: teams } } });
    await prisma.$disconnect();
  });

  it("selects exactly one default drive per customer across concurrent onboarding", async () => {
    // Public literals pass the real customer host check without depending on DNS; SSH is doubled above.
    const create = (teamId: string, host: string) => createServerProfile({
      name: `${teamId}-${host}`, host, username: "ops", password: "fixture", connectionType: "PASSWORD",
    }, { currentTeamId: teamId });
    await create(teams[0]!, "93.184.216.31");
    await Promise.all([create(teams[1]!, "93.184.216.32"), create(teams[1]!, "93.184.216.33")]);
    for (const teamId of teams) expect(await prisma.storageNode.count({ where: { teamId, isDefault: true } })).toBe(1);
  });

  it.each([
    ["ENOTFOUND", "无法解析", 49191],
    ["ECONNREFUSED", "拒绝连接", 49192],
    ["ETIMEDOUT", "超时", 49193],
  ] as const)("explains %s before authentication and retains that diagnosis on a draft", async (code, problem, port) => {
    const session = { currentTeamId: teams[0]! };
    const input = { name: prefix + code, host: "93.184.216.46", port, username: "ops", password: "fixture", connectionType: "PASSWORD" as const };
    const failure: NodeJS.ErrnoException = new Error("raw transport detail");
    failure.code = code;
    vi.mocked(requireApprovedSshHostKey).mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    const refusal = await createServerProfile(input, session).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ message: expect.stringContaining(problem) });
    if (code === "ENOTFOUND") expect(refusal).toMatchObject({ details: { field: "host" } });
    const draft = await createServerProfile({ ...input, saveAsDraftOnConnectionFailure: true }, session);
    expect(draft.enabled).toBe(false);
    expect(draft.draftReason).toBe((refusal as Error).message);
    expect(draft.draftReason).toContain(input.host);
    expect(draft.draftReason).toContain(String(port));
    expect(draft.draftReason).toContain("尚未验证凭据");
    vi.mocked(requireApprovedSshHostKey).mockRejectedValueOnce(failure);
    await expect(toggleServerEnabled(draft.id, { ...session, roles: ["admin"], userId: "admin" }))
      .rejects.toMatchObject({ message: draft.draftReason });
  });

  it("keeps verified SSH usable after a failed first installation without hiding storage failures", async () => {
    const session = { currentTeamId: teams[0]!, roles: ["admin" as const], userId: "admin" };
    const name = prefix + "-ssh-fallback";
    const create = (port: number) => createServerProfile({
      name: name + port, host: "93.184.216.47", port, username: "ops", password: "fixture",
      connectionType: "PASSWORD", managementMode: "AGENT",
    }, { currentTeamId: session.currentTeamId });
    vi.mocked(installServerAgent).mockRejectedValueOnce(new Error("missing Python")).mockRejectedValueOnce(new Error("missing Python"));
    const server = await create(22);
    expect(server.onboardingWarnings.join(" ")).toContain("missing Python");
    expect(server.onboardingStatus).toBe("READY");
    const fallback = { available: true, reason: "ssh-fallback" };
    expect((await getServerOperationTargets(session, "command", { query: name })).rows[0]).toMatchObject(fallback);
    expect((await listCommandTargetOptions(session)).find(row => row.id === server.id)).toMatchObject(fallback);
    const onUnavailable = vi.fn();
    const result = await executeCommandWithAgent({
      serverId: server.id, command: "true", timeoutMs: 1000, onUnavailable,
      expectedIdentity: { tokenHash: null, teamId: session.currentTeamId },
    });
    expect(result).toBeNull();
    expect(onUnavailable).toHaveBeenCalledWith("AGENT_OFFLINE");
    expect(await prisma.serverAgentJob.count({ where: { serverId: server.id } })).toBe(0);
    vi.mocked(createRemoteDirectory).mockRejectedValueOnce(new Error("storage denied"));
    const broken = await create(23);
    expect(broken.onboardingLastError).toContain("storage denied");
    expect((await listCommandTargetOptions(session)).find(row => row.id === broken.id)).toMatchObject({ available: false });
    await prisma.server.update({ where: { id: server.id }, data: { hostKeySha256: null } });
    expect((await listCommandTargetOptions(session)).find(row => row.id === server.id)).toMatchObject({ available: false });
  });

  it("checks storage again after a failed setup and offers the repaired server for commands", async () => {
    const session = { currentTeamId: teams[0]!, roles: ["admin" as const], userId: "admin" };
    const name = prefix + "-repair";
    vi.mocked(createRemoteDirectory).mockRejectedValueOnce(new Error("SFTP unavailable"));
    const created = await createServerProfile({
      name, host: "93.184.216.44", username: "ops", password: "fixture", connectionType: "PASSWORD",
    }, { currentTeamId: session.currentTeamId });
    const target = async () => (await getServerOperationTargets(session, "command", { query: name })).rows[0];
    expect(await target()).toMatchObject({ available: false, reason: "setup-incomplete" });
    await updateServerProfile(created.id, { description: "metadata only" }, session);
    expect(await target()).toMatchObject({ available: false });

    vi.mocked(checkStorageNodeHealth).mockResolvedValueOnce({
      healthStatus: "UNHEALTHY", lastHealthError: "cannot list root",
    } as Awaited<ReturnType<typeof checkStorageNodeHealth>>);
    const failed = await updateServerProfile(created.id, { repairStoragePath: true }, session);
    expect(failed.onboardingLastError).toContain("cannot list root");
    expect(await target()).toMatchObject({ available: false });

    await prisma.server.update({ where: { id: created.id }, data: {
      directGatewayDesiredEnabled: true, publicUrl: "https://gateway.test", fileProxyPort: 31888,
      storageNode: { update: { directAccessMode: "AUTO", publicBaseUrl: "https://gateway.test" } },
    } });
    vi.mocked(probePublicDirectGatewayHealth).mockResolvedValueOnce({ ok: false, error: "HTTP 503" });
    const gatewayFailure = await updateServerProfile(created.id, { repairStoragePath: true }, session);
    expect(gatewayFailure.onboardingLastError).toContain("HTTP 503");
    expect(await target()).toMatchObject({ available: false });
    vi.mocked(probePublicDirectGatewayHealth).mockResolvedValueOnce({ ok: true });
    const repaired = await updateServerProfile(created.id, { password: "fixture", repairStoragePath: true }, session);
    expect(repaired).toMatchObject({ enabled: true, onboardingStatus: "READY", onboardingLastError: null });
    expect(await target()).toMatchObject({ available: true, reason: null });
    const focused = await getServerInventory(session, { serverId: created.id });
    expect(focused.servers.map(server => server.id)).toEqual([created.id]);
  });

  it("preserves a concurrent credential change and deactivation during a name edit", async () => {
    const name = prefix + "-stale";
    const host = name + ".test";
    const server = await prisma.server.create({ data: { name, host, username: "ops", teamId: teams[0], password: "old", connectionType: "PASSWORD" } });
    const unlock = await acquireAdvisoryLock("server-host", host);
    const outcome = updateServerProfile(server.id, { name: "renamed" }).catch((error: unknown) => error);
    try {
      await waitForHostLock(host);
      await prisma.server.update({ where: { id: server.id }, data: { password: "replacement", enabled: false } });
    } finally {
      await unlock();
    }
    expect(await outcome).toMatchObject({ status: 409 });
    expect(await prisma.server.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({ name, password: "replacement", enabled: false });
  });

  it.each(["LINUX", "WINDOWS"] as const)("persists %s billing, preserves omitted fields and clears explicit blanks", async (operatingSystem) => {
    const name = prefix + "-" + operatingSystem;
    const profile = { name, username: "ops", billing: { expiresOn: "2026-11-09", trafficQuotaGb: "1.5", trafficQuotaMode: "out" } };
    const input = operatingSystem === "WINDOWS"
      ? { ...profile, operatingSystem, host: "93.184.216.34", rdpPassword: "secret" }
      : { ...profile, operatingSystem, host: "93.184.216.35", password: "secret", connectionType: "PASSWORD" as const };
    const owner = { currentTeamId: teams[0]! };
    await expect(createServerProfile({ ...input, billing: { expiresOn: "2026-02-30" } }, owner))
      .rejects.toMatchObject({ status: 400 });
    expect(await prisma.server.count({ where: { name, teamId: owner.currentTeamId } })).toBe(0);
    const created = await createServerProfile(input, owner);
    const read = () => prisma.server.findUniqueOrThrow({ where: { id: created.id } });
    const initial = { expiresAt: new Date("2026-11-09T15:59:59Z"), trafficQuotaBytes: BigInt(1610612736), trafficQuotaMode: "out" };
    expect(await read()).toMatchObject({ name, ...initial });
    const session = { ...owner, userId: "admin", roles: ["admin" as const] };
    await updateServerProfile(created.id, { name: "without billing", billing: undefined }, session);
    expect(await read()).toMatchObject({ name: "without billing", ...initial });
    await expect(updateServerProfile(created.id, { name: "invalid", billing: { trafficQuotaGb: "0" } }, session))
      .rejects.toMatchObject({ status: 400 });
    expect(await read()).toMatchObject({ name: "without billing", ...initial });
    await updateServerProfile(created.id, { name: "renewed", billing: { expiresOn: "", trafficQuotaGb: "2" } }, session);
    expect(await read()).toMatchObject({ name: "renewed", expiresAt: null, trafficQuotaBytes: BigInt(2147483648), trafficQuotaMode: "out" });
  });

  it("rechecks customer manage scope even when the owner and endpoint still match", async () => {
    const name = prefix + "-origin";
    const host = "93.184.216.36";
    const server = await prisma.server.create({ data: {
      name, host, username: "ops", teamId: teams[0], origin: "CUSTOMER", password: "old", connectionType: "PASSWORD",
    } });
    const unlock = await acquireAdvisoryLock("server-host", host);
    const outcome = updateServerProfile(server.id, { name: "renamed", billing: { trafficQuotaGb: "2" } },
      { userId: "operator", roles: ["operator"], currentTeamId: teams[0]! }).catch((error: unknown) => error);
    try {
      await waitForHostLock(host);
      await prisma.server.update({ where: { id: server.id }, data: { origin: "PLATFORM" } });
    } finally {
      await unlock();
    }
    expect(await outcome).toMatchObject({ status: 409 });
    expect(await prisma.server.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
      name, origin: "PLATFORM", trafficQuotaBytes: null,
    });
  });

  it.each(["LINUX", "WINDOWS"] as const)("rejects a stale %s owner even for an all-customers administrator", async (operatingSystem) => {
    const name = prefix + "-transfer-" + operatingSystem.toLowerCase();
    const host = name + ".test";
    const windows = operatingSystem === "WINDOWS";
    const server = await prisma.server.create({ data: {
      name, host, operatingSystem, username: "ops", teamId: teams[0], port: windows ? 3389 : 22,
      connectionType: "PASSWORD", password: windows ? null : "old", rdpPassword: windows ? "old" : null,
      trafficQuotaBytes: BigInt(1024),
    } });
    const unlock = await acquireAdvisoryLock("server-host", host);
    const outcome = updateServerProfile(server.id, { name: "renamed", billing: { trafficQuotaGb: "" } },
      { userId: "admin", roles: ["admin"], currentTeamId: null }).catch((error: unknown) => error);
    try {
      await waitForHostLock(host);
      await prisma.server.update({ where: { id: server.id }, data: { teamId: teams[1] } });
    } finally {
      await unlock();
    }
    expect(await outcome).toMatchObject({ status: 409 });
    expect(await prisma.server.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
      name, teamId: teams[1], trafficQuotaBytes: BigInt(1024),
    });
  });

  it("requires the Linux gateway to stop before moving an inherited drive", async () => {
    const name = prefix + "-gateway";
    const server = await prisma.server.create({ data: { name, host: name + ".test", username: "ops", teamId: teams[0],
      password: "fixture", connectionType: "PASSWORD", directGatewayKeyVersion: 4, publicUrl: "https://gateway.test", fileProxyPort: 31888 } });
    await expect(updateServerProfile(server.id, { host: "changed.test", password: "new" })).rejects.toMatchObject({ status: 422 });
    expect((await prisma.server.findUniqueOrThrow({ where: { id: server.id } })).host).toBe(name + ".test");
  });
});
